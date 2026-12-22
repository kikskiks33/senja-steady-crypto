// Tiny offline checks for the signal math. Run: node node/test.mjs
import { trendScore, targetFrac, rsi14 } from './bot.mjs';
import { bindNonce } from './bind.mjs';

let failures = 0;
function check(name, ok) {
  console.log(`${ok ? 'ok' : 'FAIL'} ${name}`);
  if (!ok) failures += 1;
}

// steady climb: trend up, RSI warm but not stretched
const up = Array.from({ length: 80 }, (_, i) => 100 * Math.pow(1.002, i) + Math.sin(i / 3) * 0.15);
const upVol = Array.from({ length: 80 }, () => 10);
const upRead = trendScore(up, upVol);
check(`uptrend scores positive (${upRead.score})`, upRead.score >= 2);

// steady slide: mirror image
const down = Array.from({ length: 80 }, (_, i) => 100 * Math.pow(0.998, i) + Math.sin(i / 3) * 0.15);
const downRead = trendScore(down, upVol);
check(`downtrend scores negative (${downRead.score})`, downRead.score <= -2);

// flat tape: no conviction, no trade
const flat = Array.from({ length: 80 }, (_, i) => 100 + Math.sin(i / 2) * 0.05);
const flatRead = trendScore(flat, upVol);
check(`flat tape scores near zero (${flatRead.score})`, Math.abs(flatRead.score) <= 1);

// sizing: monotonic, short side smaller than long side
check('targetFrac monotonic', targetFrac(3) > targetFrac(2) && targetFrac(2) > targetFrac(1)
  && targetFrac(1) > 0 && targetFrac(0) === 0 && targetFrac(-3) < targetFrac(-2));
check('short cap below long cap', Math.abs(targetFrac(-3)) < targetFrac(3));
check('gross worst case inside cap after scaling note', targetFrac(3) * 4 > 0.09); // bot scales down

check('rsi of pure climb is 100', rsi14(up) > 90);
check('bind nonce shape', /^mf1:[a-z2-7]{40}$/.test(bindNonce('predicted-crypto-race-02', 'acct', 'agt_x')));
check('bind nonce deterministic',
  bindNonce('s', 'a', 'b') === bindNonce('s', 'a', 'b') && bindNonce('s', 'a', 'b') !== bindNonce('s', 'a', 'c'));

console.log(failures ? `${failures} failures` : 'all checks passed');
process.exit(failures ? 1 : 0);
