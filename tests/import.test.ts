import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
test("installed packed SDK import and construction are inert in SSR", () => {
  assert.equal(
    lstatSync(
      new URL(
        "../examples/two-person/node_modules/@frappe/finch",
        import.meta.url,
      ),
    ).isSymbolicLink(),
    false,
  );
  const output = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
 for(const key of ['WebSocket','navigator','localStorage','window','document','fetch','RTCPeerConnection','Worker','EventSource','XMLHttpRequest','indexedDB'])Object.defineProperty(globalThis,key,{get(){throw new Error('SSR effect: '+key)},configurable:true});
 const {Call,AuthorizationError}=await import('@frappe/finch/legacy');
 const call=new Call();if(call.state!=='idle')throw new Error('bad initial state');
 if(new AuthorizationError('scope_mismatch','denied').code!=='scope_mismatch')throw new Error('error contract');
 const sdk=await import('@frappe/finch');if(new sdk.Call().snapshot.status!=='idle')throw new Error('bad initial status');if('MeetingSession' in sdk)throw new Error('old classes in the main entry');
 console.log('packed SDK SSR import + construction: inert');
 `,
    ],
    {
      cwd: new URL("../examples/two-person", import.meta.url),
      encoding: "utf8",
    },
  );
  assert.match(output, /inert/);
});
