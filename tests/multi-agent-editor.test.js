const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const TextOverlays = require('../web/text-overlays.js');
const EditorAgents = require('../web/editor-agents.js');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
const serverJs = fs.readFileSync(path.join(root, 'server/server.js'), 'utf8');

test('VoiceCutTextOverlays manages timed text overlays cleanly', () => {
  let list = [];
  const r1 = TextOverlays.addOverlay(list, { text: 'Hello World', start: 0, end: 4, position: 'center', style: 'title' }, 60);
  assert.ok(r1.added);
  list = r1.list;
  const r2 = TextOverlays.addOverlay(list, { text: 'Subscribe Now', start: 5, end: 9, position: 'bottom', style: 'badge' }, 60);
  list = r2.list;
  assert.equal(list.length, 2);
  assert.equal(TextOverlays.activeAt(list, 2.0).length, 1);
  assert.equal(TextOverlays.activeAt(list, 2.0)[0].text, 'Hello World');
  assert.equal(TextOverlays.activeAt(list, 4.5).length, 0);
  assert.equal(TextOverlays.activeAt(list, 6.0)[0].style, 'badge');
  const rem = TextOverlays.removeMatching(list, 'subscribe');
  assert.equal(rem.removed, 1);
  assert.equal(rem.list.length, 1);
  assert.equal(TextOverlays.normalize([{ text: 'Bad', start: 5, end: 4 }], 60).length, 0);
});

test('VoiceCutTextOverlays.draw renders word-wrapped text overlay boxes without throwing', () => {
  const ops = [];
  const ctx = {
    font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, textAlign: '', textBaseline: '',
    save: () => ops.push('save'),
    restore: () => ops.push('restore'),
    measureText: (t) => ({ width: String(t).length * 10 }),
    beginPath: () => {},
    roundRect: () => {},
    rect: () => {},
    moveTo: () => {},
    lineTo: () => {},
    fill: () => ops.push('fill'),
    stroke: () => ops.push('stroke'),
    fillText: (t, x, y) => ops.push({ op: 'fillText', t, x, y }),
    strokeText: (t) => ops.push({ op: 'strokeText', t }),
  };
  TextOverlays.draw(ctx, [{ text: 'WATCH TILL THE END', start: 0, end: 3, position: 'top', style: 'badge', fontScale: 1.2, color: '#ffffff' }], 1280, 720);
  assert.ok(ops.includes('fill'));
  assert.ok(ops.some((o) => o && o.op === 'fillText' && o.t.includes('WATCH')));
});

test('Multi-agent orchestrator delegates compound prompt across specialist agents', () => {
  const prompt = 'Cut from 0:05 to 0:08, remove background voices and claps, set music volume to 15%, add text "Subscribe!" from 0:00 to 0:04 at bottom with badge style, format captions in 2-word pairs with progressive streaming, generate music "warm lofi beat" for 15 seconds, generate sound effect "whoosh transition" for 3 seconds, generate image "purple podcast mic", and generate video "aerial hills sunrise".';
  const plan = EditorAgents.planLocalMultiAgent(prompt, { duration: 60, currentTime: 0 });
  assert.equal(plan.matched, true);
  const agents = plan.agentPlan.map((s) => s.agent);
  for (const required of ['timeline', 'audio', 'music', 'sfx', 'media', 'captions', 'text']) {
    assert.ok(agents.includes(required), `Expected agent "${required}" in ${agents.join(', ')}`);
  }
  const ov = plan.actions.find((a) => a.type === 'addTextOverlay');
  assert.ok(ov);
  assert.equal(ov.text, 'Subscribe!');
  assert.equal(ov.start, 0);
  assert.equal(ov.end, 4);
  assert.equal(ov.position, 'bottom');
  assert.equal(ov.style, 'badge');
  assert.ok(plan.actions.some((a) => a.type === 'generateImage'));
  assert.ok(plan.actions.some((a) => a.type === 'generateVideo'));
  assert.ok(plan.actions.some((a) => a.type === 'generateMusic'));
  assert.ok(plan.actions.some((a) => a.type === 'generateSfx'));
});

test('All smart presets match real actions and rank dynamically by prompt', () => {
  assert.ok(EditorAgents.PRESETS.length >= 15);
  for (const preset of EditorAgents.PRESETS) {
    const plan = EditorAgents.planLocalMultiAgent(preset.prompt, { duration: 60, currentTime: 0 });
    assert.equal(plan.matched, true, `Preset "${preset.id}" must parse cleanly`);
    assert.ok(plan.actions.length >= 1, `Preset "${preset.id}" must emit at least one action`);
  }
  const capTop = EditorAgents.suggestPresetsForPrompt('2-word streaming captions shorts', 3);
  assert.equal(capTop[0].id, 'shorts-streaming-captions');
  const revTop = EditorAgents.suggestPresetsForPrompt('grand hall vocal reverb echo', 3);
  assert.equal(revTop[0].id, 'grand-hall-cinematic');
  assert.ok(EditorAgents.GROQ_SETUP_STEPS.some((s) => s.includes('GROQ_API_KEY')));
});

test('App wires multi-agent UI, init calls, text overlay burn-in, and CI regression fixes', () => {
  assert.match(html, /id="editorAgentFeed"/);
  assert.match(html, /id="agentPresetGrid"/);
  assert.match(html, /id="textOverlayLayer"/);
  assert.match(html, /web\/text-overlays\.js/);
  assert.match(html, /web\/editor-agents\.js/);
  assert.match(html, /GROQ_API_KEY/);

  assert.match(appJs, /initDialogueCleanup\(\);\s*initVocalReverb\(\);\s*initTextOverlays\(\);\s*initEditorChat\(\);/);
  assert.match(appJs, /streamMix:\s*totalInputBytes\s*>\s*64\s*\*\s*1024\s*\*\s*1024/);
  assert.doesNotMatch(appJs, /Exporting video and audio\. Keep the app open\./);
  assert.match(appJs, /VoiceCutTextOverlays\.draw\(ctx, VoiceCutTextOverlays\.activeAt\(project\.textOverlays/);

  assert.match(serverJs, /'addTextOverlay'/);
  assert.match(serverJs, /'generateMusic'/);
  assert.match(serverJs, /'generateSfx'/);
  assert.match(serverJs, /'generateImage'/);
  assert.match(serverJs, /'generateVideo'/);
  assert.match(serverJs, /agentPlan/);
});
