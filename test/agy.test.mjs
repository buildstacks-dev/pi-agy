import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { permissionDetails } from '../dist/src/permission.js';
import { behindNotice, buildCatchup } from '../dist/src/context.js';
import extension from '../dist/extensions/agy.js';

function fixture(t, scenario = 'normal', answer = () => 'Allow once') {
  const cwd = mkdtempSync(resolve('.lab-native-'));
  const binary = `${cwd}/agy`;
  writeFileSync(binary, `#!${process.execPath}\n${readFileSync('test/fake.mjs','utf8')}`, {mode:0o700});
  writeFileSync(`${cwd}/scenario`, scenario);
  process.env.PI_AGY_BIN = binary;
  process.env.SYNTHETIC_API_KEY = 'not-for-agy';
  process.env.PI_CODING_AGENT_DIR = cwd;
  const hooks = {}, commands = {}, dialogs = [], working = [], events = [], notices = [], statuses = {}, widgets = {}, descriptions = {};
  // The Pi session as the extension sees it: branch entries (for stamps) and
  // the conversation, which grows by one exchange per run like a real chat.
  const entries = [], allEntries = [], history = [{role:'user',content:'prior'}, {role:'assistant',content:[]}];
  let provider;
  const ctx = { cwd, mode:'tui', model:{provider:'agy',api:'agy-acp',id:'cli'}, hasUI:true, isProjectTrusted:()=>true,
    sessionManager:{ getBranch:()=>entries, getEntries:()=>allEntries },
    ui:{ notify:(text,type)=>notices.push({text,type}), setStatus:(key,text)=>statuses[key]=text,
      setWidget:(key,lines)=>widgets[key]=lines, setWorkingMessage:text=>working.push(text), async select(title,options,config) {
      dialogs.push({title,options,config});
      return answer(config.signal);
    } } };
  const register = () => extension({ on:(name,fn)=>hooks[name]=fn, registerCommand:(name,command)=>{ commands[name]=command.handler; descriptions[name]=command.description; },
    appendEntry:(customType,data)=>{ const entry={id:`e${allEntries.length}`,type:'custom',customType,data}; entries.push(entry); allEntries.push(entry); },
    registerProvider(name,config){ assert.equal(name,'agy'); provider=config; } });
  register();
  const log = () => existsSync(`${cwd}/audit`) ? readFileSync(`${cwd}/audit`,'utf8').trim().split('\n').map(JSON.parse) : [];
  const run = async (options={},content='hello',foreground=true,messages) => {
    if (foreground) hooks.turn_start({},ctx);
    const stream = provider.streamSimple(ctx.model,{messages: messages ??
      [{role:'system',content:'private'}, ...history, {role:'user',content}]},options);
    const types=[];
    for await (const event of stream) {
      types.push(event.type);
      events.push(event);
    }
    const result = {...await stream.result(), types};
    if (!messages) {
      history.push({role:'user',content});
      const reply = result.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n');
      if (reply) history.push({role:'assistant',content:[{type:'text',text:reply}]});
    }
    return result;
  };
  // A Pi restart: extension memory gone, session entries and chat remain.
  const restart = async () => { await hooks.session_shutdown(); register(); };
  t.after(async()=>{
    await hooks.session_shutdown();
    rmSync(cwd,{recursive:true,force:true});
    delete process.env.PI_AGY_BIN; delete process.env.SYNTHETIC_API_KEY; delete process.env.PI_CODING_AGENT_DIR;
  });
  return {ctx,run,log,dialogs,working,commands,hooks,events,notices,statuses,widgets,descriptions,entries,allEntries,history,restart,
    cwd, setScenario:s=>writeFileSync(`${cwd}/scenario`,s), ids:()=>provider.models.map(m=>m.id)};
}

test('normal Pi turn: only ACP, no hook, Auto before first prompt, stream, usage and session reuse',async t=>{
  const f=fixture(t);
  assert.deepEqual(f.log(),[]);
  const result=await f.run({onPayload:()=>({text:'replaced'})});
  assert.deepEqual(result.types,['start','thinking_start','thinking_delta','thinking_end','text_start','text_delta','text_end','done']);
  assert.equal(result.usage.totalTokens,5);
  assert.deepEqual(result.content,[{type:'thinking',thinking:'AGY · pwd'},{type:'text',text:'Ready ✓'}]);
  assert(f.working.some(s=>s?.includes('pwd')));
  assert.deepEqual((await f.run()).content,result.content);
  const [launch,...packets]=f.log();
  assert.deepEqual(launch.argv,['acp']);
  assert(!launch.env.some(k=>k.startsWith('PI_') || k.includes('API_KEY')));
  assert.deepEqual(packets.map(p=>p.method),['initialize','session/new','session/set_config_option','session/prompt','session/prompt']);
  assert.equal(packets[2].params.value,'auto');
  // The first prompt restores the one earlier exchange; the second is in step.
  assert.deepEqual(packets[3].params.prompt,[{type:'text',text:'replaced'}]);
  assert.deepEqual(packets[4].params.prompt,[{type:'text',text:'hello'}]);
  assert.equal(f.widgets['agy-context'],undefined);
  assert.equal(f.dialogs.length,0);
});

const network = {
  HTTP_PROXY:'http://user:p%40ss@upper.invalid:1', HTTPS_PROXY:'http://upper.invalid:2', ALL_PROXY:'socks5h://upper.invalid:3', NO_PROXY:'localhost,.upper.invalid',
  http_proxy:'http://lower.invalid:1', https_proxy:'http://lower.invalid:2', all_proxy:'socks5h://lower.invalid:3', no_proxy:'127.0.0.1,.lower.invalid',
  SSL_CERT_FILE:'/sample/ssl.pem', SSL_CERT_DIR:'/sample/certs', CURL_CA_BUNDLE:'/sample/curl.pem',
  REQUESTS_CA_BUNDLE:'/sample/requests.pem', GIT_SSL_CAINFO:'/sample/git.pem', NODE_EXTRA_CA_CERTS:'/sample/node.pem',
};
const secrets = {MADE_UP_API_KEY:'not-for-agy', MADE_UP_TOKEN:'not-for-agy', SSH_AUTH_SOCK:'/sample/agent.sock'};
const fixed = '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin';

// Sets variables for one test; undefined unsets. The fake AGY reports what came through the watchdog.
async function received(t, vars) {
  const before = Object.fromEntries(Object.keys(vars).map(name=>[name,process.env[name]]));
  const apply = values => { for (const [name,value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  } };
  t.after(()=>apply(before));
  const f=fixture(t,'environment');
  apply(vars);
  assert.equal((await f.run()).stopReason,'stop');
  const [{env},{values}]=f.log();
  return {names:env, values};
}

test('PATH, proxy and certificate settings reach AGY unchanged, and nothing else does',async t=>{
  const PATH=`/sample/home/.local/bin:/bin:/sample/with space:/opt/homebrew/bin:/usr/local/bin:/usr/bin`;
  const {names,values}=await received(t,{...network,...secrets,PATH,
    SSH_CONNECTION:'192.0.2.1 1234 192.0.2.2 22', XDG_RUNTIME_DIR:'/sample/run', DBUS_SESSION_BUS_ADDRESS:'unix:path=/sample/bus',
  });
  assert.deepEqual(values,{...network,PATH});
  const expected=['HOME','PATH','LANG','SSH_CONNECTION',...Object.keys(network)];
  // macOS can add this variable at process startup.
  const injected = process.platform === 'darwin' ? ['__CF_USER_TEXT_ENCODING'] : [];
  assert.deepEqual(names.filter(name=>!injected.includes(name)).sort(),expected.sort());
  for (const name of Object.keys(secrets)) assert(!names.includes(name),name);
});

test('unset proxy and certificate settings are absent; empty and relative PATH entries are dropped',async t=>{
  const unset=Object.fromEntries(Object.keys(network).map(name=>[name,undefined]));
  const {values}=await received(t,{...unset,PATH:':/sample/first::.:node_modules/.bin:../up:~/bin:/usr/bin:/sample/last:'});
  assert.deepEqual(values,{PATH:'/sample/first:/usr/bin:/sample/last:/usr/local/bin:/opt/homebrew/bin:/bin'});
});

for (const PATH of [undefined,'']) test(`${PATH === undefined ? 'a missing' : 'an empty'} PATH falls back to the fixed folders`,async t=>{
  assert.equal((await received(t,{PATH})).values.PATH,fixed);
});

test('Projects gets one line per call, including late failure, separate from reply text',async t=>{
  const f=fixture(t,'activity');
  const result=await f.run();
  assert.deepEqual(f.events.map(e=>[e.type,e.contentIndex]),[
    ['start',undefined],['text_start',0],['text_delta',0],['text_end',0],
    ['thinking_start',1],['thinking_delta',1],['thinking_start',2],['thinking_delta',2],['thinking_end',2],
    ['text_start',3],['text_delta',3],['thinking_delta',1],['thinking_end',1],
    ['text_delta',3],['text_end',3],['done',undefined],
  ]);
  const live=[];
  for (const e of f.events) {
    if (e.type.endsWith('_start')) live[e.contentIndex]='';
    if (e.type.endsWith('_delta')) live[e.contentIndex]+=e.delta;
    if (e.type.endsWith('_end')) assert.equal(e.content,live[e.contentIndex]);
  }
  assert.deepEqual(live,['Checking.','AGY · Read file  '+'x'.repeat(89)+' (failed)','AGY · run_command','All Ready ✓']);
  assert.deepEqual(result.content.map(c=>c.text ?? c.thinking),live);
  assert.equal(result.content.filter(c=>c.type==='text').map(c=>c.text).join('\n'),'Checking.\nAll Ready ✓');
});

for (const reason of ['aborted','error']) test(`open activity closes on ${reason}`,async t=>{
  const f=fixture(t,reason==='aborted'?'activity-cancel':'activity-error');
  const controller=new AbortController();
  const turn=f.run({signal:controller.signal});
  if (reason==='aborted') {
    await until(()=>f.events.some(e=>e.type==='thinking_delta'));
    controller.abort();
  }
  const result=await turn;
  assert.equal(result.stopReason,reason);
  assert.deepEqual(result.types,['start','text_start','text_delta','text_end','thinking_start','thinking_delta','thinking_end','error']);
  assert.equal(f.events.at(-2).contentIndex,1);
});

test('discovery sends no prompt, selection negotiates mode then model and tree resets session',async t=>{
  const f=fixture(t);
  await f.commands['agy-models']('',f.ctx);
  assert.deepEqual(f.ids(),['cli','one','two']);
  let reloaded;
  extension({ on(){}, registerCommand(){}, registerProvider(_,config){ reloaded=config; } });
  assert.deepEqual(reloaded.models.map(m=>m.id),f.ids());
  assert(!f.log().some(p=>p.method==='session/prompt'));
  await f.commands['agy-mode']('plan',f.ctx);
  f.ctx.model.id='two';
  assert.equal((await f.run()).stopReason,'stop');
  assert.deepEqual(f.log().filter(p=>p.method==='session/set_config_option').map(p=>p.params.value),['auto','plan','two']);
  await f.hooks.session_tree();
  await f.run();
  // The tree move reopens the stamped session and re-applies plan + model two.
  assert.deepEqual(f.log().filter(p=>p.method==='session/set_config_option').map(p=>p.params.value),['auto','plan','two','plan','two']);
  assert(f.log().some(p=>p.method==='session/load'));
  assert.equal(f.log().filter(p=>p.method==='initialize').length,3);
});

for (const scenario of ['unsupported','ignored','drift']) test(`reject ${scenario} mode`,async t=>{
  const f=fixture(t,scenario);
  assert.equal((await f.run()).stopReason,'error');
  assert.equal(f.log().some(p=>p.method==='session/prompt'),scenario==='drift');
});

for (const [answer,expected] of [['Allow once','yes'],['Reject once','no'],[undefined,undefined],['Allow always',undefined]]) {
  test(`Auto still asks: ${answer ?? 'Escape'}; distrust option labels`,async t=>{
    const f=fixture(t,'ask',()=>answer);
    assert.equal((await f.run()).stopReason,'stop');
    assert.equal(f.dialogs.length,1);
    assert.equal(f.dialogs[0].config.blockedKind,'permission');
    assert.deepEqual(f.dialogs[0].options,['Reject once','Allow once']);
    assert.deepEqual(f.log().at(-1).result.outcome,expected ? {outcome:'selected',optionId:expected}:{outcome:'cancelled'});
  });
}
for (const scenario of ['duplicate','foreign','ambiguous','permanent','huge','headless']) test(`dismiss ${scenario} request`,async t=>{
  const f=fixture(t,scenario);
  if (scenario==='headless') f.ctx.hasUI=false;
  assert.equal((await f.run()).stopReason,'stop');
  assert.equal(f.dialogs.length,0);
  assert.deepEqual(f.log().at(-1).result.outcome,{outcome:'cancelled'});
});

test('TUI shows the actual command and working directory; a failed dialog never approves',async t=>{
  const f=fixture(t,'command',()=>{throw Error('closed');});
  f.ctx.mode='tui';
  await f.run();
  assert.match(f.dialogs[0].title,/\$ touch r0/);
  assert.match(f.dialogs[0].title,/\/sample/);
  assert.deepEqual(f.log().at(-1).result.outcome,{outcome:'cancelled'});
});

test('parallel permissions are reviewed serially with independent choices',async t=>{
  let active=0,max=0,n=0;
  const f=fixture(t,'parallel',async()=>{ max=Math.max(++active,max); await sleep(15); active--; return n++?'Reject once':'Allow once'; });
  await f.run();
  assert.equal(max,1);
  assert.deepEqual(f.log().filter(p=>p.result).map(p=>[p.id,p.result.outcome.optionId]),[['r0','yes'],['r1','no']]);
});

test('abort while reviewing cancels ACP, closes the dialog and ignores late approval',async t=>{
  const controller=new AbortController();
  const f=fixture(t,'ask',async()=>{ controller.abort(); await sleep(50); return 'Allow once'; });
  assert.equal((await f.run({signal:controller.signal})).stopReason,'aborted');
  await sleep(70);
  assert(f.dialogs[0].config.signal.aborted);
  assert(f.log().some(p=>p.method==='session/cancel'));
  assert(!f.log().some(p=>p.result?.outcome?.optionId));
});

test('an image is sent to AGY as an ACP image block, with or without text',async t=>{
  const f=fixture(t);
  const data=Buffer.from('fake-png-bytes').toString('base64');
  const result=await f.run({},[{type:'text',text:'look at this'},{type:'image',data,mimeType:'image/png'}]);
  assert.equal(result.stopReason,'stop');
  // The one earlier exchange is restored as text; the image travels as a block.
  const firstPrompt=f.log().find(p=>p.method==='session/prompt').params.prompt;
  assert.match(firstPrompt[0].text,/User: prior/);
  assert.match(firstPrompt[0].text,/\[Latest message\]\nlook at this/);
  assert.deepEqual(firstPrompt[1],{type:'image',data,mimeType:'image/png'});
  const second=fixture(t);
  const imageOnly=await second.run({},[{type:'image',data,mimeType:'image/webp'}]);
  assert.equal(imageOnly.stopReason,'stop');
  const secondPrompt=second.log().find(p=>p.method==='session/prompt').params.prompt;
  assert.equal(secondPrompt.at(-1).type,'image');
  assert.match(secondPrompt[0].text,/User: prior/);
});

test('an unsupported or empty image is refused before AGY starts',async t=>{
  const f=fixture(t);
  assert.equal((await f.run({},[{type:'image',data:'eA==',mimeType:'image/tiff'}])).stopReason,'error');
  assert.equal((await f.run({},[{type:'image',data:'',mimeType:'image/png'}])).stopReason,'error');
  assert.deepEqual(f.log(),[]);
});

test('background, aborted, and untrusted requests never launch AGY',async t=>{
  const f=fixture(t);
  assert.equal((await f.run({},'background',false)).stopReason,'error');
  assert.equal((await f.run({signal:AbortSignal.abort()})).stopReason,'aborted');
  f.ctx.isProjectTrusted=()=>false;
  assert.equal((await f.run()).stopReason,'error');
  assert.deepEqual(f.log(),[]);
});

const alive=pid=>{ try { process.kill(pid,0); return true; } catch(error) { if(error.code==='ESRCH') return false; throw error; } };
async function until(check,timeout=5000) {
  for(const end=Date.now()+timeout;!check();await sleep(20)) if(Date.now()>end) throw Error(`Timed out: ${check}`);
}
const processes=log=>{ const {pid,watchdog}=log.find(e=>e.pid); return [pid,-pid,watchdog,log.find(e=>e.child).child]; };

for (const scenario of ['tree','stubborn','crash','hang']) test(`no process is left behind: ${scenario}`,async t=>{
  const f=fixture(t,scenario);
  const controller=new AbortController();
  const turn=f.run({signal:controller.signal});
  if (scenario==='hang') {
    await until(()=>f.log().some(p=>p.method==='session/prompt'));
    controller.abort();
  }
  const {stopReason}=await turn;
  assert.equal(stopReason,{crash:'error',hang:'aborted'}[scenario] ?? 'stop');
  if (scenario==='tree' || scenario==='stubborn') assert(processes(f.log()).every(alive));
  await f.hooks.session_shutdown();
  await until(()=>processes(f.log()).every(pid=>!alive(pid)));
  assert(f.log().some(p=>p.term),'asked politely first');
});

test('AGY is stopped even when Pi itself is killed',async t=>{
  const f=fixture(t,'tree');
  const owner=spawn(process.execPath,['--input-type=module','-e',`
    import { NativeSession } from ${JSON.stringify(new URL('../dist/src/native.js',import.meta.url).href)};
    const session=new NativeSession(process.env.PI_AGY_BIN,process.cwd());
    await session.open('auto'); process.send('ready'); setInterval(()=>{},1000);
  `],{cwd:f.ctx.cwd,stdio:['ignore','ignore','inherit','ipc']});
  await once(owner,'message');
  const running=processes(f.log());
  assert(running.every(alive));
  owner.kill('SIGKILL');
  await until(()=>running.every(pid=>!alive(pid)));
});

test('permission details: only the text of an edit is shortened, and that is said',()=>{
  const input={Path:'/p/a.txt',Content:'y'.repeat(9000)};
  const short=permissionDetails({toolCallId:'x',name:'write_file',kind:'edit',args:input,rawInput:input});
  assert.equal(short.hidden,8000);
  assert.match(short.text,/8000 more characters/);
  assert.equal(permissionDetails({toolCallId:'x',name:'run_command',kind:'execute',rawInput:{CommandLine:'z'.repeat(5000)}}),undefined);
});

const promptTexts = f => f.log().filter(p=>p.method==='session/prompt')
  .map(p=>p.params.prompt.filter(b=>b.type==='text').map(b=>b.text).join('\n'));
const noticeOf = f => f.widgets['agy-context']?.[0];

for (const path of ['failed reopen','behind']) {
  test(`context sync, ${path}: onPayload can redact restored history and the latest message`,async t=>{
    const f=fixture(t);
    const seen=[];
    const options={onPayload:async ({text})=>{
      seen.push(text);
      return {text:text.replaceAll('PRIVATE_MARKER','[removed]')};
    }};
    await f.run(options,'original PRIVATE_MARKER');
    if (path==='failed reopen') f.setScenario('load-fails');
    else f.history.push(...exchange('other question','other answer PRIVATE_MARKER'));
    await f.restart();
    assert.equal((await f.run(options,'continue PRIVATE_MARKER')).stopReason,'stop');
    assert.equal(seen.length,2);
    assert.match(seen[1],path==='failed reopen' ? /User: original PRIVATE_MARKER/ : /Assistant: other answer PRIVATE_MARKER/);
    assert.match(seen[1],/\[Latest message\]\ncontinue PRIVATE_MARKER/);
    assert.deepEqual(promptTexts(f),seen.map(text=>text.replaceAll('PRIVATE_MARKER','[removed]')));
  });
}

test('context sync, in step: a restart reopens the stamped session and sends only the latest message',async t=>{
  const f=fixture(t);
  assert.equal((await f.run({},'first')).stopReason,'stop');
  assert.deepEqual(f.entries.at(-1).data,{sessionId:'s1',turns:1,covered:2,notice:undefined});
  await f.restart();
  assert.equal((await f.run({},'second')).stopReason,'stop');
  assert(f.log().some(p=>p.method==='session/load'));
  assert.equal(f.log().filter(p=>p.method==='session/new').length,1);
  assert.equal(promptTexts(f).at(-1),'second');
  assert.equal(noticeOf(f),undefined);
});

test('context sync, in step: Escape keeps the session and the next message just continues it',async t=>{
  const f=fixture(t,'activity-cancel');
  const controller=new AbortController();
  const turn=f.run({signal:controller.signal},'long task');
  await until(()=>f.events.some(e=>e.type==='thinking_delta'));
  controller.abort();
  assert.equal((await turn).stopReason,'aborted');
  // The stopped turn was still given to AGY, so it is stamped.
  assert.equal(f.entries.at(-1).data.turns,1);
  assert.equal((await f.run({},'corrected')).stopReason,'stop');
  assert.equal(promptTexts(f).at(-1),'corrected');
  assert.equal(f.log().filter(p=>p.method==='initialize').length,1);
  assert.equal(noticeOf(f),undefined);
});

test('context sync, AGY is behind: messages from another model are sent in the same session',async t=>{
  const f=fixture(t);
  await f.run({},'agy question');
  f.history.push({role:'user',content:'other question'},{role:'assistant',content:[{type:'text',text:'other answer'}]});
  await f.restart();
  assert.equal((await f.run({},'back to agy')).stopReason,'stop');
  const sent=promptTexts(f).at(-1);
  assert.match(sent,/other question/);
  assert.match(sent,/other answer/);
  assert.match(sent,/\[Latest message\]\nback to agy/);
  assert.doesNotMatch(sent,/User: prior/);
  assert.equal(f.log().filter(p=>p.method==='session/new').length,1);
  assert(f.log().some(p=>p.method==='session/load'));
  assert.equal(noticeOf(f),undefined);
});

test('context sync, AGY is ahead: going back in the tree or forking starts a new session',async t=>{
  for (const fork of [false,true]) {
    const f=fixture(t);
    await f.run({},'turn one');
    await f.run({},'turn two');
    // Go back to just after turn one: later history and stamps leave the branch.
    f.history.length=4;
    f.entries.length=1;
    // A fork is a new Pi session without the later stamp, so only the replay count shows it.
    if (fork) f.allEntries.length=1;
    await f.hooks.session_tree();
    assert.equal((await f.run({},'earlier point')).stopReason,'stop');
    assert.equal(f.log().some(p=>p.method==='session/load'),fork);
    assert.equal(newSessions(f),2);
    const sent=promptTexts(f).at(-1);
    assert.match(sent,/User: prior/);
    assert.match(sent,/turn one/);
    assert.doesNotMatch(sent,/turn two/);
    assert.equal(noticeOf(f),undefined);
  }
});

test("context sync, can't reopen: a lost AGY session is rebuilt in a new one",async t=>{
  const f=fixture(t);
  await f.run({},'first');
  f.setScenario('load-fails');
  await f.restart();
  assert.equal((await f.run({},'second')).stopReason,'stop');
  assert(f.log().some(p=>p.method==='session/load'));
  assert.equal(f.log().filter(p=>p.method==='session/new').length,2);
  const sent=promptTexts(f).at(-1);
  assert.match(sent,/User: prior/);
  assert.match(sent,/first/);
  assert.match(sent,/\[Latest message\]\nsecond/);
  assert.equal(noticeOf(f),undefined);
});

test('context sync, shortened AGY history: a short turn count starts a new session',async t=>{
  const f=fixture(t);
  await f.run({},'one');
  await f.run({},'two');
  f.setScenario('load-short');
  await f.restart();
  assert.equal((await f.run({},'three')).stopReason,'stop');
  assert.equal(f.log().filter(p=>p.method==='session/new').length,2);
  assert.match(promptTexts(f).at(-1),/\[Latest message\]\nthree/);
});

test('context sync, too big: first plus recent exchanges, and the notice counts what was left out',async t=>{
  const f=fixture(t);
  const messages=[];
  for (let i=0;i<12;i++) messages.push(
    {role:'user',content:`MARKER-${i} ${'x'.repeat(2000)}`},
    {role:'assistant',content:[{type:'text',text:`reply ${i}`}]});
  messages.push({role:'user',content:'latest please'});
  const result=await f.run({},{},true,messages);
  assert.equal(result.stopReason,'stop');
  const sent=promptTexts(f).at(-1);
  const included=[...sent.matchAll(/MARKER-(\d+)/g)].map(m=>Number(m[1]));
  assert(included.includes(0) && included.includes(11));
  assert(!included.includes(5));
  assert.equal(noticeOf(f),
    `AGY started a new session. It has your first message and the last ${included.length-1} exchanges. ${12-included.length} exchanges in between were left out.`);
  assert(sent.length < 18000);
});

test('context sync, behind and too big: most recent missed exchanges, notice counts the rest',async t=>{
  const f=fixture(t);
  await f.run({},'start');
  for (let i=0;i<10;i++) f.history.push(
    {role:'user',content:`OTHER-${i} ${'y'.repeat(2000)}`},
    {role:'assistant',content:[{type:'text',text:`other reply ${i}`}]});
  await f.restart();
  assert.equal((await f.run({},'catch me up')).stopReason,'stop');
  const sent=promptTexts(f).at(-1);
  const included=[...sent.matchAll(/OTHER-(\d+)/g)].map(m=>Number(m[1]));
  assert(included.includes(9) && !included.includes(0));
  assert.equal(f.log().filter(p=>p.method==='session/new').length,1);
  assert.equal(noticeOf(f),
    `AGY was missing 10 exchanges. It now has the last ${included.length} of them; ${10-included.length} were left out.`);
});

test('context sync, catch-up failing: the turn still completes with only the latest message',async t=>{
  const f=fixture(t);
  const evil={role:'user',get content(){ throw Error('boom'); }};
  const messages=[evil,{role:'assistant',content:[{type:'text',text:'old reply'}]},{role:'user',content:'latest only'}];
  const result=await f.run({},{},true,messages);
  assert.equal(result.stopReason,'stop');
  assert.equal(promptTexts(f).at(-1),'latest only');
  assert.equal(noticeOf(f),"AGY started a new session with only your latest message. It can't see anything above.");
});

test('context sync, no screen: the notice is the first line of the reply',async t=>{
  const f=fixture(t);
  f.ctx.mode='print';
  f.ctx.hasUI=false;
  const evil={role:'user',get content(){ throw Error('boom'); }};
  const messages=[evil,{role:'assistant',content:[{type:'text',text:'old reply'}]},{role:'user',content:'latest only'}];
  const result=await f.run({},{},true,messages);
  assert.equal(result.stopReason,'stop');
  const text=result.content.filter(c=>c.type==='text').map(c=>c.text).join('\n');
  assert.equal(text.split('\n')[0],"AGY started a new session with only your latest message. It can't see anything above.");
  assert.match(text,/Ready ✓/);
});

const exchange = (question, answer) => [{role:'user',content:question},{role:'assistant',content:[{type:'text',text:answer}]}];
const newSessions = f => f.log().filter(p=>p.method==='session/new').length;

test('context sync, newest exchange too long: it is cut, marked and named in the notice, never skipped',async t=>{
  const f=fixture(t);
  f.history.length=0;
  for (let i=0;i<5;i++) f.history.push(...exchange(`Q-${i}`,`short ${i}`));
  f.history.push(...exchange('NEWEST',`${'z'.repeat(17000)} THE-END`));
  assert.equal((await f.run({},'continue')).stopReason,'stop');
  const sent=promptTexts(f).at(-1);
  assert.match(sent,/User: Q-0/);
  assert.match(sent,/User: NEWEST/);
  assert.match(sent,/middle of this exchange left out/);
  assert.match(sent,/THE-END/);
  assert(sent.length < 16500);
  assert.equal(noticeOf(f),'AGY started a new session. It has your first message and the last exchange. 4 exchanges in between were left out. The most recent one was too long, so its middle was left out.');
});

test('catch-up: recent exchanges are an unbroken run, and a long first message never forces a cut',()=>{
  const make=(...sizes)=>sizes.map((n,i)=>({user:`#${i} ${'x'.repeat(n)}`,lines:[]}));
  const gap=buildCatchup(make(10,10,900,10,10),true,500);
  assert.deepEqual([...gap.text.matchAll(/#(\d)/g)].map(m=>m[1]),['0','3','4']);
  assert.deepEqual([gap.includedFirst,gap.recent,gap.omitted,gap.cut],[true,2,2,false]);
  const longFirst=buildCatchup(make(400,300),true,500);
  assert.deepEqual([longFirst.includedFirst,longFirst.recent,longFirst.omitted,longFirst.cut],[false,1,1,false]);
  const only=buildCatchup(make(900),false,500);
  assert(only.cut && only.text.length<=500);
  assert.equal(behindNotice(only),'AGY was missing 1 exchange. It now has them. The most recent one was too long, so its middle was left out.');
  assert.equal(buildCatchup([],true).included,0);
});

test('context sync, compaction: an older stamp is not trusted, and the notice says AGY has a summary',async t=>{
  for (const restart of [true,false]) {
    const f=fixture(t);
    for (let i=0;i<4;i++) await f.run({},`turn ${i}`);
    f.entries.push({type:'compaction',summary:'SUMMARY'});
    f.history.length=0;
    f.history.push({role:'user',content:'SUMMARY'});
    // Enough later turns that the old count would look as if AGY were just behind.
    for (let i=0;i<6;i++) f.history.push(...exchange(`OTHER-${i}`,'answer'));
    await f.hooks.session_compact();
    if (restart) await f.restart();
    assert.equal((await f.run({},'back')).stopReason,'stop');
    const sent=promptTexts(f).at(-1);
    assert.match(sent,/SUMMARY/);
    for (let i=0;i<6;i++) assert.match(sent,new RegExp(`OTHER-${i}`));
    assert.equal(newSessions(f),2);
    assert.match(noticeOf(f),/Pi compacted this chat, so AGY has Pi's summary/);
    // A stamp made after the compaction is good again.
    await f.restart();
    await f.run({},'and on');
    assert.equal(newSessions(f),2);
    assert.equal(promptTexts(f).at(-1),'and on');
  }
});

test('context sync, notice stays: a complete later catch-up does not hide what is still missing',async t=>{
  const f=fixture(t);
  f.history.length=0;
  for (let i=0;i<12;i++) f.history.push(...exchange(`Q-${i} ${'x'.repeat(2000)}`,'reply'));
  await f.run({},'one');
  const first=noticeOf(f);
  assert.match(first,/left out/);
  f.history.push(...exchange('other question','other answer'));
  await f.restart();
  await f.run({},'two');
  assert.equal(newSessions(f),1);
  assert.equal(noticeOf(f),first);
  // A second gap is added below the first, and both survive a restart.
  for (let i=0;i<10;i++) f.history.push(...exchange(`OTHER-${i} ${'y'.repeat(2000)}`,'reply'));
  await f.restart();
  await f.run({},'three');
  await f.restart();
  await f.run({},'four');
  assert.equal(newSessions(f),1);
  assert.equal(f.widgets['agy-context'].length,2);
  assert.equal(f.widgets['agy-context'][0],first);
  assert.match(f.widgets['agy-context'][1],/^AGY was missing 10 exchanges\./);
});

test('context sync, Escape or shutdown while reopening stops at once and starts nothing else',async t=>{
  for (const how of ['escape','shutdown']) {
    const f=fixture(t);
    await f.run({},'one');
    await f.restart();
    f.setScenario('load-hang');
    const controller=new AbortController();
    const turn=f.run({signal:controller.signal},'two');
    await until(()=>f.log().some(p=>p.method==='session/load'));
    const started=Date.now();
    if (how==='escape') controller.abort(); else await f.hooks.session_shutdown();
    assert.equal((await turn).stopReason,how==='escape'?'aborted':'error');
    assert(Date.now()-started < 3000);
    assert.equal(newSessions(f),1);
    // The stopped message never reached AGY, so it goes with the next one.
    f.setScenario('normal');
    assert.equal((await f.run({},'three')).stopReason,'stop');
    assert.match(promptTexts(f).at(-1),/User: two[^]*\[Latest message\]\nthree/);
    assert.equal(newSessions(f),1);
  }
});

test('context sync, unconfirmed cleanup while reopening: no second AGY is started, then or later',async t=>{
  const f=fixture(t);
  await f.run({},'one');
  await f.restart();
  f.setScenario('load-orphan');
  for (const message of ['two','three']) {
    const result=await f.run({},message);
    assert.equal(result.stopReason,'error');
    assert.match(result.errorMessage,/cleanup unconfirmed/);
  }
  assert.equal(newSessions(f),1);
  assert.equal(f.log().filter(p=>p.method==='initialize').length,2);
  // Let the fixture close: this extension instance rightly refuses to.
  f.hooks.session_shutdown=async()=>{};
});

const picture={type:'image',data:Buffer.from('fake').toString('base64'),mimeType:'image/png'};

test('context sync, replay count: turns of text, tool, text and image turns still reopen the same session',async t=>{
  const f=fixture(t,'activity');
  const contents=['one','two',[{type:'text',text:'look'},picture],[picture],[picture],'last'];
  for (const [i,content] of contents.entries()) {
    assert.equal((await f.run({},content)).stopReason,'stop');
    assert.equal(f.entries.at(-1).data.turns,i+1);
    await f.restart();
  }
  assert.equal((await f.run({},'after')).stopReason,'stop');
  assert.equal(f.log().filter(p=>p.method==='session/load').length,contents.length);
  assert.equal(newSessions(f),1);
  assert.equal(promptTexts(f).at(-1),'after');
});

test('context sync, stopped turn: a partial reply still counts once after a restart',async t=>{
  const f=fixture(t,'activity-cancel');
  const controller=new AbortController();
  const turn=f.run({signal:controller.signal},'long task');
  await until(()=>f.events.some(e=>e.type==='thinking_delta'));
  controller.abort();
  await turn;
  await f.restart();
  f.setScenario('activity');
  assert.equal((await f.run({},'corrected')).stopReason,'stop');
  assert.equal(newSessions(f),1);
  assert.equal(promptTexts(f).at(-1),'corrected');
});

test('context sync, AGY ahead by an image-only turn: going back or forking starts a new session',async t=>{
  // 'normal' replies tool first, which a replay can't show; Pi's own stamps do.
  // A fork has no later stamp, so there the reply after a reply gives it away.
  for (const [scenario,fork] of [['normal',false],['activity',false],['activity',true]]) {
    const f=fixture(t,scenario);
    await f.run({},'turn one');
    await f.run({},[picture]);
    f.history.length=4;
    f.entries.length=1;
    if (fork) f.allEntries.length=1;
    await f.hooks.session_tree();
    assert.equal((await f.run({},'earlier point')).stopReason,'stop');
    assert.equal(newSessions(f),2);
    assert.match(promptTexts(f).at(-1),/User: turn one/);
  }
});

test('context sync, an image-only turn that began with a tool: a short count is safe',async t=>{
  const f=fixture(t);
  await f.run({},'one');
  await f.run({},[picture]);
  await f.restart();
  assert.equal((await f.run({},'next')).stopReason,'stop');
  assert.equal(newSessions(f),2);
  assert.match(promptTexts(f).at(-1),/User: one[^]*\[image\][^]*\[Latest message\]\nnext/);
});

test('/agy-mode says it keeps the conversation, and does',async t=>{
  const f=fixture(t);
  await f.run({},'one');
  let title;
  f.ctx.ui.select=async text=>{ title=text; return 'plan'; };
  await f.commands['agy-mode']('',f.ctx);
  assert.match(title,/keeps the conversation/);
  assert.match(f.descriptions['agy-mode'],/keeps the conversation/);
  await f.run({},'two');
  assert.equal(newSessions(f),1);
  assert.equal(promptTexts(f).at(-1),'two');
});

test('a program that is not agy, or is missing, is refused before anything starts',async t=>{
  const f=fixture(t);
  for (const binary of ['agy','/bin/sh',`${f.ctx.cwd}/missing/agy`]) {
    process.env.PI_AGY_BIN=binary;
    assert.equal((await f.run()).stopReason,'error');
  }
  assert.deepEqual(f.log(),[]);
});
