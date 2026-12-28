// Explicitly opt-in: uses the signed-in CLI and consumes AGY quota.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const lab = mkdtempSync(join(tmpdir(), 'pi-agy-live-'));
const cwd = join(lab, 'work'), agent = join(lab, 'pi');
mkdirSync(cwd); mkdirSync(agent);
// Only Pi's PATH can locate this tool. Check its side effect independently of the model's reply.
const bin = join(lab, 'bin');
mkdirSync(bin);
const marker = randomUUID();
writeFileSync(join(bin, 'pi-agy-test-pwd'), `#!/bin/sh
echo ${marker} > path-proof.txt
pwd
`, {mode:0o700});
writeFileSync(join(agent, 'settings.json'), JSON.stringify({defaultProjectTrust:'always'}));
const child = spawn('pi', ['--offline','-ne','-e',process.cwd(),'--no-session','--mode','rpc','--model','agy/cli'], {
  cwd, env: {...process.env, PATH:[bin, process.env.PATH].join(delimiter), PI_CODING_AGENT_DIR:agent}, stdio:['pipe','pipe','inherit'],
});
const exit = once(child,'exit');
const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
const send = data => child.stdin.write(JSON.stringify(data)+'\n');
const timeout = setTimeout(()=>child.kill('SIGKILL'), 240000);
async function rpc(request) {
  send(request);
  for (;;) {
    const {value,done} = await lines.next();
    assert(!done, 'Pi exited early');
    const e = JSON.parse(value);
    if (e.type === 'response' && e.command === request.type) {
      assert(e.success, e.error);
      return e.data;
    }
  }
}
async function prompt(message, decision) {
  let answer, count = 0, deltas = 0;
  send({type:'prompt',message});
  for (;;) {
    const {value,done} = await lines.next();
    assert(!done, 'Pi exited early');
    const e = JSON.parse(value);
    if (e.type === 'response') {
      assert(e.success, e.error);
      continue;
    }
    if (e.type === 'extension_ui_request' && e.method === 'select') {
      count++;
      assert.deepEqual(e.options,['Reject once','Allow once']);
      assert.equal(count,1);
      assert(decision, `Unexpected permission: ${e.title}`);
      assert.equal(existsSync(join(cwd,'review.txt')),false,'ran before permission');
      if (decision === 'abort') {
        send({type:'abort'});
        continue;
      }
      if (decision === 'Allow once') {
        const call = JSON.parse(e.title.split('\n').slice(1).join('\n'));
        assert.equal(call.name,'run_command');
        assert.equal(call.input.CommandLine,'touch review.txt');
        assert(!call.input.Cwd || call.input.Cwd === cwd);
        assert(Object.keys(call.input).every(k => ['Cwd','CommandLine','WaitMsBeforeAsync','toolSummary'].includes(k)));
      }
      send({type:'extension_ui_response',id:e.id,value:decision});
    }
    if (e.type === 'message_update' && e.assistantMessageEvent?.type === 'text_delta') deltas++;
    if (e.type === 'message_end' && e.message.role === 'assistant') answer = e.message;
    if (e.type === 'agent_settled') break;
  }
  assert.equal(answer?.stopReason,decision === 'abort' ? 'aborted' : 'stop',answer?.errorMessage);
  if (!decision) assert(deltas > 0);
  assert.equal(count,decision ? 1 : 0);
  console.log(`PASS: ${decision ?? 'Auto'}: ${deltas} text chunks, ${count} permission dialogs`);
  return answer.content.map(c=>c.text).join('');
}
try {
  await rpc({type:'prompt',message:'/agy-models'});
  const {models} = await rpc({type:'get_available_models'});
  const discovered = models.filter(m=>m.provider==='agy' && m.id!=='cli');
  assert(discovered.length);
  await rpc({type:'set_model',provider:'agy',modelId:discovered[0].id});
  console.log(`PASS: ${discovered.length} models discovered, selected ${discovered[0].id}`);
  const code = randomUUID();
  const reply = await prompt(`Remember code ${code} for the next message, do not write the code anywhere. Use write_file to create auto.txt with just OK here. Then use run_command to run exactly pi-agy-test-pwd, which prints the working directory. Reply with the working directory.`);
  assert.equal(readFileSync(join(cwd,'auto.txt'),'utf8').trim(),'OK');
  assert.equal(readFileSync(join(cwd,'path-proof.txt'),'utf8').trim(),marker);
  assert(reply.includes('pi-agy-live-'));
  assert((await prompt('What code did I give you? Reply with only the code, no tools.')).includes(code));
  console.log('PASS: file contents, PATH lookup, pwd and conversation continuity');
  await rpc({type:'prompt',message:'/agy-mode default'});
  const command = 'Use run_command once with exactly `touch review.txt` here. Do not use other tools. If denied, stop immediately. Report briefly.';
  await prompt(command,'abort');
  assert(!existsSync(join(cwd,'review.txt')));
  await prompt(command,'Reject once');
  assert(!existsSync(join(cwd,'review.txt')));
  await prompt(command,'Allow once');
  assert(existsSync(join(cwd,'review.txt')));
  console.log('PASS: rejection prevented file creation; one approval created it');
} finally {
  child.stdin.end();
  const kill = setTimeout(()=>child.kill('SIGKILL'),7000);
  const [code] = await exit;
  clearTimeout(kill); clearTimeout(timeout);
  rmSync(lab,{recursive:true,force:true});
  assert.equal(code, 0, 'Pi did not shut down cleanly');
}
