// Local visual preview: render classic poses of any animal/coat to a PNG sheet.
// Usage: node tools/rig/preview.cjs <animal> <coat> [out.png]
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..');
const { loadUpstream } = require(path.join(ROOT, 'spec', 'tools', 'lib', 'upstream-vm.cjs'));
const { createCanvas } = require(path.join(ROOT, 'tools', 'node_modules', '@napi-rs', 'canvas'));

const animal = process.argv[2] || 'cat';
const coat = process.argv[3] || 'black';
const outFile = process.argv[4] || path.join(__dirname, 'preview.png');

const up = loadUpstream(ROOT);
const rig = up.global;
rig.CatRig.coat = coat;
rig.CatClips.animal = animal;

console.log('clips:', Object.keys(rig.CatClips.clips).join(', '));
const animalDef = rig.CatRig.ANIMALS[animal] || rig.CatRig.ANIMALS[coat];
const animalScale = Number(animalDef && animalDef.scale) || 1;

const CELL = 300, COLS = 3;
const shots = [
    ['idle', 0], ['walk', 0], ['walk', 4],
    ['sit', 0], ['lieDown', 0], ['sleep', 0],
    ['stretch', 0], ['run', 0], ['pawL', 0],
].filter(([c]) => c === 'stretch' || rig.CatClips.clips[c]);

const rows = Math.ceil(shots.length / COLS);
const canvas = createCanvas(CELL * COLS, CELL * rows);
const ctx = canvas.getContext('2d');
ctx.fillStyle = '#F2EFE6';
ctx.fillRect(0, 0, canvas.width, canvas.height);

shots.forEach(([clip, yawIdx], i) => {
    const cx = (i % COLS) * CELL + CELL / 2;
    const cy = Math.floor(i / COLS) * CELL + CELL / 2;
    let pose;
    if (clip === 'stretch') {
        pose = rig.CatClips.stretchAt(0.5, 24);
    } else {
        const c = rig.CatClips.clips[clip];
        const count = Array.isArray(c.frames) ? c.frames.length : 16;
        const t = 0.5;
        const yaw = 0;
        pose = c.pose(t, yaw);
        if (clip === 'sleep') pose.fx.phase = t;
    }
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(1.4 * animalScale, 1.4 * animalScale);
    try {
        rig.CatRig.draw(ctx, pose, { coat });
    } catch (e) {
        console.error('draw error on', clip, e.message);
    }
    ctx.restore();
    ctx.fillStyle = '#777';
    ctx.font = '12px sans-serif';
    ctx.fillText(clip, (i % COLS) * CELL + 8, Math.floor(i / COLS) * CELL + 16);
});

fs.writeFileSync(outFile, canvas.toBuffer('image/png'));
console.log('wrote', outFile, fs.statSync(outFile).size, 'bytes');
