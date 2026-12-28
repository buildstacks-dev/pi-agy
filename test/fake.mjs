import { createInterface } from 'node:readline';
import { readFileSync, appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
const scenario = readFileSync('scenario', 'utf8');
const log = obj => appendFileSync('audit', JSON.stringify(obj)+'\n');
log({argv:process.argv.slice(2), env:Object.keys(process.env), pid:process.pid, watchdog:process.ppid});
if (scenario === 'environment') log({values:Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => /^PATH$|_PROXY$|CERT|CA_BUNDLE$|CAINFO$/i.test(name)))});
// A child that ignores a polite stop, and for 'stubborn' and 'hang' a leader that does too.
if (['tree','stubborn','hang','crash'].includes(scenario)) {
  const child = spawn(process.execPath, ['-e', `
    process.on('SIGTERM', () => require('node:fs').appendFileSync('audit', '{"term":true}\\n'));
    setTimeout(() => process.exit(1), 20000);
    process.send('ready');
  `], {stdio:['ignore','ignore','ignore','ipc']});
  await once(child,'message');
  log({child:child.pid});
  if (scenario === 'stubborn' || scenario === 'hang') { process.on('SIGTERM',()=>{}); setTimeout(()=>process.exit(1),20000); }
}
const sessionId = 'local';
const send = data => console.log(JSON.stringify({jsonrpc:'2.0', ...data}));
const update = update => send({method:'session/update',params:{sessionId,update}});
const response = (id,result) => send({id,result});
const values = {mode:'default', model:'one'};
const configOptions = () => Object.entries(values).map(([id,currentValue])=>({id,currentValue,type:'select',
  options:(id === 'model' ? ['one','two'] : scenario === 'unsupported' ? ['default'] : ['default','auto','plan']).map(value=>({value}))}));
let turn, remaining;
function finish() {
  update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Ready ✓'}});
  response(turn,{stopReason:'end_turn',usage:{inputTokens:2,outputTokens:3,totalTokens:5}});
}
function ask(id) {
  const options = [{kind:'allow_always',name:'Allow once',optionId:'never'},
    {kind:'reject_once',name:'Allow once',optionId:'no'}, {kind:'allow_once',name:'Reject once',optionId:'yes'}];
  if (scenario === 'duplicate') options[0].optionId = 'yes';
  if (scenario === 'ambiguous') options[0].kind = 'allow_once';
  if (scenario === 'permanent') options.pop();
  const toolCall = {toolCallId:`tool-${id}`,title:scenario === 'huge' ? 'x'.repeat(5000) : `touch ${id}`};
  if (scenario === 'command') Object.assign(toolCall, {name:'run_command',rawInput:{CommandLine:`touch ${id}`,Cwd:'/sample'},kind:'execute'});
  send({id,method:'session/request_permission',params:{options,toolCall,sessionId:scenario === 'foreign'?'other':sessionId}});
}
for await (const line of createInterface({input:process.stdin})) {
  const packet = JSON.parse(line);
  const {method,id,params} = packet;
  log(packet);
  if (method === 'initialize') response(id,{protocolVersion:1});
  else if (method === 'session/new') response(id,{sessionId,configOptions:configOptions()});
  else if (method === 'session/set_config_option') {
    if (scenario !== 'ignored') values[params.configId] = params.value;
    const config = {configOptions:configOptions()};
    response(id,config);
    update({sessionUpdate:'config_option_update',...config});
  } else if (method === 'session/prompt') {
    turn = id;
    if (scenario === 'crash') process.exit(3);
    else if (scenario === 'hang') continue;
    else if (scenario === 'drift') update({sessionUpdate:'current_mode_update',currentModeId:'accept-edits'});
    else if (scenario.startsWith('activity')) {
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Checking.'}});
      const call={sessionUpdate:'tool_call',toolCallId:'a',title:'Read\nfile\u001b\u202e'+'x'.repeat(120),status:'pending',rawInput:{secret:'private'}};
      update(call);
      if (scenario==='activity-cancel') continue;
      if (scenario==='activity-error') { response(turn,{stopReason:'refusal'}); continue; }
      update(call);
      update({sessionUpdate:'tool_call_update',toolCallId:'a',status:'in_progress',title:'changed'});
      update({sessionUpdate:'tool_call',toolCallId:'b',name:'run_command',title:'private',rawInput:{CommandLine:'private'},status:'completed'});
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'All '}});
      for (let i=0;i<2;i++) update({sessionUpdate:'tool_call_update',toolCallId:'a',status:'failed',rawOutput:'private'});
      finish();
    } else if (['normal','environment','tree','stubborn'].includes(scenario)) {
      update({sessionUpdate:'tool_call',toolCallId:'action',title:'pwd',status:'completed'});
      finish();
    } else {
      remaining = scenario === 'parallel' ? 2 : 1;
      for (let i=0;i<remaining;i++) ask(`r${i}`);
    }
  } else if (method === 'session/cancel' && scenario !== 'hang') response(turn,{stopReason:'cancelled'});
  else if (packet.result && --remaining === 0) finish();
}
