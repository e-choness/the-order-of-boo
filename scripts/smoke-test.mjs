// Headless smoke test for a production build (dist/): validates every level's data,
// boots the game, plays each mission for a while and checks a few known regressions.
// Software WebGL (SwiftShader), so no GPU is needed. Run it in the official Playwright
// image — see docs/DEVELOPMENT.md ("Smoke test"). Exits non-zero on any failure.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const DIST = path.resolve(process.argv[2] ?? 'dist');
const SIM_SECONDS = Number(process.env.SMOKE_SECONDS ?? 60);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream', '.ogg': 'audio/ogg', '.woff2': 'font/woff2', '.woff': 'font/woff', '.json': 'application/json', '.txt': 'text/plain' };

const server = http.createServer((req, res) => {
  const url = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = path.join(DIST, url === '/' ? 'index.html' : url);
  if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}/`;

const failures = [];
const fail = (msg) => { failures.push(msg); console.log(`  ✗ ${msg}`); };
const ok = (msg) => console.log(`  ✓ ${msg}`);

const LAUNCH = { args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'] };
// every page gets its own browser: SwiftShader keeps native memory per process, and
// several missions in one browser can exhaust it
async function open(url) {
  const browser = await chromium.launch(LAUNCH);
  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  page.on('requestfailed', (r) => errors.push(`request failed: ${r.url()}`));
  page.on('response', (r) => { if (r.status() >= 400) errors.push(`HTTP ${r.status()}: ${r.url()}`); });
  page.on('crash', () => console.log(`  ! page crashed (${elapsed()})`));
  // software rendering: the Low preset keeps SwiftShader fast (no AO, shadows or SMAA)
  await page.addInitScript(() => {
    if (!localStorage.getItem('boo.settings.v1')) localStorage.setItem('boo.settings.v1', JSON.stringify({ quality: 'low' }));
  });
  await page.goto(url);
  return { page, errors, close: () => browser.close() };
}
const t0 = Date.now();
const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(0)}s`;

try {
  // 1 ── level data
  console.log('Level validation (/#validate)');
  {
    const { page, errors, close } = await open(`${BASE}#validate`);
    const results = await page.waitForFunction(() => window.__validation, null, { timeout: 180000 }).then((h) => h.jsonValue());
    for (const r of results) {
      if (r.issues.length) fail(`${r.id}: ${r.issues.join('; ')}`);
      else ok(`${r.id}: ${r.colliders} colliders, no issues`);
    }
    for (const e of errors) fail(`validate page: ${e}`);
    await close();
  }

  // 2 ── play every mission, each in a fresh page (the frame loop is paused with
  //      ?throttle so the test drives the simulation and renders itself)
  console.log('Missions');
  const boot = async (levelId) => {
    const s = await open(`${BASE}?throttle=1e9`);
    await s.page.waitForFunction(() => document.querySelector('.title-screen'), null, { timeout: 240000 });
    await s.page.evaluate((id) => window.__app.startMission(window.__LEVELS.find((l) => l.id === id)), levelId);
    await s.page.waitForFunction(() => window.__app.screen === 'play' && window.__app.game, null, { timeout: 240000 });
    await s.page.evaluate(() => { window.__app.input.allowUnlocked = true; document.querySelector('.click-to-play')?.remove(); });
    return s;
  };
  const levels = await (async () => {
    const { page, close } = await open(`${BASE}?throttle=1e9`);
    await page.waitForFunction(() => window.__LEVELS, null, { timeout: 240000 });
    // Ravensworth (the largest house) outgrows SwiftShader's memory in headless Chromium — its
    // data is still checked by /#validate above; opt in with SMOKE_LEVELS=all or a list of ids
    const only = process.env.SMOKE_LEVELS === 'all' ? null : (process.env.SMOKE_LEVELS ?? 'academy,hollowell,thornbury').split(',');
    const ids = (await page.evaluate(() => window.__LEVELS.map((l) => l.id))).filter((id) => !only || only.includes(id));
    await close();
    return ids;
  })();
  for (const id of levels) {
    const { page, errors, close } = await boot(id);
    const r = await page.evaluate((secs) => {
      const app = window.__app, g = app.game;
      // wander: walk forward, turning every few seconds, casting Slumber Mist now and then
      for (let t = 0; t < secs && !g.ended; t += 0.05) {
        app.input.down.add('KeyW');
        if (Math.floor(t / 2) % 3 === 0) app.input.mouseDX = 30;
        if (Math.floor(t * 20) % 160 === 0) app.input.pressed.add('Mouse0');
        g.update(0.05);
        app.input.endFrame();
        if (Math.floor(t * 20) % 400 === 0) app.renderer.render(0.05);
      }
      app.input.clear();
      app.renderer.render(0.016);
      return { t: Math.round(g.time), ended: g.ended, npcs: g.npcs.map((n) => `${n.def.id}:${n.state}`).join(' ') };
    }, SIM_SECONDS);
    if (errors.length) for (const e of errors) fail(`${id}: ${e}`);
    else ok(`${id}: ${r.t}s simulated${r.ended ? ' (mission ended)' : ''} · ${r.npcs}`);
    await close();
  }

  // 3 ── regressions
  console.log('Regressions');
  {
    const { page, errors, close } = await boot('hollowell');
    const res = await page.evaluate(() => {
      const g = window.__app.game;
      g.intro = 0;
      const out = {};
      // feeding a pet the carried treat removes it from the Boo's hand
      const treat = g.throwables.find((t) => t.def.kind === 'treat');
      const pet = g.npcs.find((n) => n.def.treat && n.def.talk);
      if (treat && pet) {
        for (const n of g.npcs) if (n.isHuman) n.seeing = 0;
        g.pickUp(treat);
        g.talkToPet(pet);
        out.treat = !treat.mesh.parent && pet.befriended && g.carrying === null;
        // a second chat can't start (or queue more lines) while the first is still playing
        g.talkToPet(pet);
        const queued = g.timers.length;
        g.talkToPet(pet);
        out.chatBusy = g.isChatting() && queued > 0 && g.timers.length === queued;
      }
      // timers queued during play never fire once the mission is over
      let fired = false;
      g.after(0.1, () => { fired = true; });
      g.end('timeout');
      for (let k = 0; k < 10; k++) g.update(0.05);
      out.timerDropped = !fired;
      return out;
    });
    if (res.treat === true) ok('treat leaves the hand when a pet is befriended'); else fail(`treat still attached after befriending a pet (${JSON.stringify(res)})`);
    if (res.chatBusy) ok('pet chat blocks a second overlapping chat'); else fail('pet chat did not mark itself busy');
    if (res.timerDropped) ok('game timers are dropped when the mission ends'); else fail('a game timer fired after the mission ended');
    // restart from the results screen, then quit to the menu and render it
    const after = await page.evaluate(async () => {
      const app = window.__app;
      const academy = window.__LEVELS.find((l) => l.id === 'academy');
      await app.startMission(academy);
      for (let k = 0; k < 40; k++) { app.game.update(0.05); app.input.endFrame(); }
      const restarted = app.screen === 'play' && !app.game.ended;
      app.disposeGame();
      app.screen = 'title';
      app.renderer.setScene(app.menuLevel.scene, app.menuCam);
      app.renderer.render(0.016);
      return restarted;
    });
    if (after) ok('restart from the results screen, then quit to the menu'); else fail('restart from the results screen did not reach play');
    for (const e of errors) fail(`regressions: ${e}`);
    await close();
  }
} catch (e) {
  fail(`crashed: ${e.stack ?? e}`);
} finally {
  server.close();
}

console.log(failures.length ? `\n${failures.length} failure(s)` : '\nAll smoke tests passed 🎃');
process.exit(failures.length ? 1 : 0);
