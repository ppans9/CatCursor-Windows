'use strict';
// Extract data-only clips from the upstream JS truth rig. Only development /
// build-time code (never shipped to user runtimes).
const fs = require('node:fs');
const path = require('node:path');
const { toPlainData, sha256Hex } = require('./canonical.cjs');
const { FAMILY_HOOKS, compileHookForFamily } = require('./hook-lowerings.cjs');
const { CAPABILITY_IDS } = require('./capabilities.cjs');

const HOOK_NAMES = ['face', 'faceUnder', 'ears', 'skull', 'paint', 'pose', 'lumps', 'tailPaint', 'tailShape', 'tailRadius'];
const SKIN_HOOK_FAMILY = {
    black: 'standard', orange: 'standard', baitang: 'standard', xuanfeng: 'standard',
    golden: 'golden_shaded', rabbit: 'rabbit',
    calico: 'calico', panda: 'panda', maodie: 'maodie',
    dog: 'canine', pug: 'canine', dachshund: 'canine',
    retriever: 'canine_upstream', hamster: 'hamster',
    silver: 'silver', devon: 'devon', longhair: 'longhair',
};
const ROLE_MAP = {
    Idle: 'idle',
    Locomotion: 'locomotion',
    Push: 'push',
    Rest: 'rest',
    Sleep: 'sleep',
    Wake: 'wake',
    Recovery: 'recovery',
    Gesture: 'gesture',
    Action: 'action',
    Prop: 'prop',
};
const PLACEMENT_MAP = {
    StableEnvelope: 'stable_envelope',
    ExactSilhouette: 'exact_silhouette',
    Interactive: 'interactive',
};
const GAIT_MAP = {
    None: 'none',
    FollowGait: 'follow_gait',
};

function parseContracts(root) {
    const file = path.join(root, 'src', 'animation_contract.h');
    const text = fs.readFileSync(file, 'utf8');
    const re = /C\(\s*ClipRole::(\w+)\s*,\s*PlacementClass::(\w+)\s*,\s*GaitFamily::(\w+)\s*,\s*([-+0-9.eE]+)\s*,\s*"([^"]+)"\s*\)/g;
    const contracts = [];
    let m;
    while ((m = re.exec(text)) !== null) {
        const [, roleRaw, placementRaw, gaitRaw, tauRaw, id] = m;
        if (roleRaw === 'Unknown') continue;
        const role = ROLE_MAP[roleRaw];
        const placement = PLACEMENT_MAP[placementRaw];
        const gaitFamily = GAIT_MAP[gaitRaw];
        const blendTau = Number(tauRaw);
        if (!role || !placement || !gaitFamily || !Number.isFinite(blendTau)) {
            throw new Error(`unrecognized contract entry in animation_contract.h: ${m[0]}`);
        }
        contracts.push({
            id,
            role,
            placement,
            gaitFamily,
            transition: blendTau > 0 ? 'blend' : 'cut',
            blendTau,
            version: 1,
        });
    }
    if (contracts.length !== 68) {
        throw new Error(`expected 68 animation contracts, parsed ${contracts.length}`);
    }
    const ids = new Set();
    for (const c of contracts) {
        if (ids.has(c.id)) throw new Error(`duplicate contract id ${c.id}`);
        ids.add(c.id);
    }
    return contracts;
}

function parseClassicTable(root) {
    const file = path.join(root, 'src', 'rig', 'pose_clips.h');
    const text = fs.readFileSync(file, 'utf8');
    const start = text.indexOf('inline const ClipInfo* clipTable()');
    if (start < 0) throw new Error('clipTable() not found in pose_clips.h');
    const end = text.indexOf('return t;', start);
    if (end < 0) throw new Error('clipTable() end not found in pose_clips.h');
    const sub = text.slice(start, end);
    const re = /\{\s*"([A-Za-z0-9]+)"\s*,\s*"[^"]*"\s*,\s*([0-9.]+)\s*,\s*(true|false)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\}/g;
    const rows = [];
    let m;
    while ((m = re.exec(sub)) !== null) {
        rows.push({
            key: m[1],
            duration: Number(m[2]),
            loop: m[3] === 'true',
            frames: Number(m[4]),
            dirs: Number(m[5]),
            count: Number(m[6]),
        });
    }
    if (rows.length !== 16) throw new Error(`expected 16 classic clip table rows, parsed ${rows.length}`);
    return rows;
}

function detectHooks(upstream, animalName) {
    const animal = upstream.CatRig.ANIMALS && upstream.CatRig.ANIMALS[animalName];
    if (!animal) throw new Error(`animal "${animalName}" not found in upstream CatRig.ANIMALS`);
    const hooks = {};
    for (const name of HOOK_NAMES) {
        if (typeof animal[name] === 'function') hooks[name] = true;
    }
    return hooks;
}

function resolveSkinMeta(upstream, skin) {
    const animal = upstream.CatRig.ANIMALS[skin.animal];
    if (!animal) throw new Error(`skin ${skin.key}: animal "${skin.animal}" not found`);
    const coat = upstream.CatRig.COATS && upstream.CatRig.COATS[skin.coat];
    if (!coat) throw new Error(`skin ${skin.key}: coat "${skin.coat}" not found`);
    const owner = coat.animal || (skin.rig === 'local' && upstream.CatRig.ANIMALS[skin.coat] ? skin.coat : skin.animal);
    const detected = detectHooks(upstream, owner);
    const hookFamily = SKIN_HOOK_FAMILY[skin.key];
    if (!hookFamily) {
        throw new Error(`skin ${skin.key}: no hook family mapping registered (fail-closed)`);
    }
    const hooks = FAMILY_HOOKS[hookFamily].slice();
    if (hookFamily === 'standard' && hooks.length === 0 && Object.keys(detected).length > 0) {
        throw new Error(`skin ${skin.key}: standard family has unexpected upstream hooks [${Object.keys(detected).join(', ')}]`);
    }
    // Every upstream hook on the owning animal must be declared by the family lowering;
    // otherwise fail closed instead of silently dropping an upstream hook.
    const undeclared = Object.keys(detected).filter(k => !hooks.includes(k));
    if (undeclared.length > 0) {
        throw new Error(`skin ${skin.key}: upstream hooks [${undeclared.join(', ')}] not declared by hook family "${hookFamily}" (fail-closed)`);
    }
    return {
        owner,
        hooks,
        family: hookFamily,
        hookFamily,
        animalScale: Number(animal.scale) || 1,
        detectedHooks: Object.keys(detected),
    };
}

function buildHookPrograms(upstream, skin, meta) {
    const programs = {};
    const usedCaps = new Set();
    const ownerAnimal = upstream.CatRig.ANIMALS[meta.owner];
    for (const kind of meta.hooks) {
        const upstreamFn = ownerAnimal && ownerAnimal[kind];
        const upstreamHash = typeof upstreamFn === 'function' ? sha256Hex(String(upstreamFn)) : null;
        let compiled;
        try {
            compiled = compileHookForFamily(meta.family, kind);
        } catch (err) {
            const diag = [
                `hook compile failed: animal=${skin.animal}`,
                `skin=${skin.key}`,
                `family=${meta.family}`,
                `hook=${kind}`,
                `owner=${meta.owner}`,
                `upstreamHash=${upstreamHash || 'none'}`,
                err && err.code ? `code=${err.code}` : null,
                err && err.message ? err.message : String(err),
            ].filter(Boolean).join(' ');
            const wrapped = new Error(diag);
            wrapped.failClosed = true;
            throw wrapped;
        }
        const entry = {
            name: compiled.name,
            kind,
            mode: compiled.mode,
            capabilities: compiled.capabilities,
            sourceHash: compiled.sourceHash,
            codeBase64: compiled.codeBase64,
            codeSize: compiled.codeSize,
            stepLimit: compiled.stepLimit,
            instructionCount: compiled.instructionCount,
            upstreamHash,
        };
        programs[kind] = entry;
        for (const cap of compiled.capabilities) usedCaps.add(cap);
    }
    const capabilities = CAPABILITY_IDS.filter(id => usedCaps.has(id));
    return { programs, capabilities };
}

function poseArray(p) {
    const f = (o, k, d = 0) => (o && typeof o[k] === 'number') ? o[k] : d;
    const r = p.root, pe = p.pelvis, ch = p.chest, h = p.head;
    const el = p.earL, er = p.earR;
    const fl = p.legFL, fr = p.legFR, bl = p.legBL, br = p.legBR;
    const t = p.tail, e = p.eyes;
    const m = p.mouth || {}, sp = p.spinner || {}, sh = p.shadow || {}, fx = p.fx || {};
    return [
        f(r,'x'), f(r,'y'), f(r,'z'), f(r,'yaw'), f(r,'pitch'), f(r,'roll'), f(r,'pivotY'), f(r,'squash',1),
        f(pe,'x'), f(pe,'y'), f(pe,'z'), f(pe,'roll'),
        f(ch,'x'), f(ch,'y'), f(ch,'z'), f(ch,'roll'),
        f(h,'x'), f(h,'y'), f(h,'z'), f(h,'yaw'), f(h,'pitch'), f(h,'roll'),
        f(el,'pitch'), f(el,'splay'), f(er,'pitch'), f(er,'splay'),
        f(fl,'x'), f(fl,'y'), f(fl,'z'), f(fl,'curl'),
        f(fr,'x'), f(fr,'y'), f(fr,'z'), f(fr,'curl'),
        f(bl,'x'), f(bl,'y'), f(bl,'z'), f(bl,'curl'),
        f(br,'x'), f(br,'y'), f(br,'z'), f(br,'curl'),
        f(t,'lift'), f(t,'side'), f(t,'curlUp'), f(t,'curlSide'), f(t,'wave'), f(t,'phase'), f(t,'ground',1),
        f(e,'open',1), f(e,'lookX'), f(e,'lookY'), f(e,'happy'), f(e,'dizzy'), f(e,'phase'),
        f(m,'open'),
        f(sp,'alpha'), f(sp,'phase'),
        f(sh,'alpha',1), f(sh,'scale',1),
        f(fx,'zzz'), f(fx,'hearts'), f(fx,'stars'), f(fx,'impactL'), f(fx,'impactR'), f(fx,'purr'),
        f(fx,'meow'), f(fx,'loud',1), f(fx,'boil'), f(fx,'phase'),
    ];
}

function makeRecorder(upstream, rigOverride) {
    const { CatRig, CatPose } = rigOverride || upstream;
    return function recordFrame(out, pose, coat, adjustTail, meta = {}) {
        const raw = CatPose.make(pose);
        let tail = null;
        CatRig.coat = coat;
        const sk = CatRig.solve(pose);
        if (typeof adjustTail === 'function') {
            adjustTail(sk.tail, sk._.tr);
            tail = [];
            for (let i = 0; i < 13; i++) {
                const p = sk.tail[i];
                tail.push(p ? p.x : 0, p ? p.y : 0, p ? p.z : 0);
            }
        }
        out.frames.push({
            p: poseArray(raw),
            b: meta.board || 0,
            h: meta.height || 0,
            f: meta.fold || 0,
            tail,
        });
    };
}

const TAU = 2 * Math.PI;
const restYaw = -Math.PI / 4;

function addClip(out, contracts, kind, dirs, count, duration, loop, sample) {
    const contract = contracts[kind];
    if (!contract) throw new Error(`clip kind ${kind} has no contract`);
    const clip = {
        kind,
        contract: contract.id,
        dirs,
        count,
        duration,
        loop: !!loop,
        frames: [],
    };
    const before = out.frames.length;
    for (let d = 0; d < dirs; d++) {
        for (let f = 0; f < count; f++) sample(d, f, count);
    }
    const expected = dirs * count;
    if (out.frames.length - before !== expected) {
        throw new Error(`clip ${contract.id}: expected ${expected} frames, recorded ${out.frames.length - before}`);
    }
    clip.frames = out.frames;
    out.clipFrames.push({ clip, start: before, count: expected });
}

function collectClips(out) {
    return out.clipFrames.map(({ clip, start, count }) => ({
        ...clip,
        frames: out.frames.slice(start, start + count),
    }));
}

function extractShared({ upstream, contracts, classicTable }) {
    const { CatRig, CatClips, CatPose } = upstream;
    const out = { frames: [], clipFrames: [] };
    const recordFrame = makeRecorder(upstream);
    const ease = t => t * t * (3 - 2 * t);

    // Classic 16 clips sampled using the golden-regression convention.
    for (const row of classicTable) {
        const key = row.key;
        const contractIndex = contracts.findIndex(c => c.id === `clip.${key}`);
        if (contractIndex < 0) throw new Error(`classic clip "${key}" has no clip.${key} contract`);
        const c = CatClips.clips[key];
        if (!c || typeof c.pose !== 'function') throw new Error(`CatClips.clips.${key} missing`);
        addClip(out, contracts, contractIndex, row.dirs, row.count, row.duration, row.loop, (d, f, n) => {
            const yaw = row.dirs === 1 ? -Math.PI / 4 : TAU * d / row.dirs;
            const t = f / (c.loop ? n : n - 1);
            const pose = key === 'stretch' ? CatClips.stretchAt(t, 24) : c.pose(t, yaw);
            pose.root.yaw += yaw;
            if (key === 'sleep') pose.fx.phase = t;
            recordFrame(out, pose, 'black', undefined, {});
        });
    }

    // Shared directional gait / gesture rest clips (kind ids 18..25, 39, 40).
    const { idle, walk, run, lieDown, sleep, wake } = CatClips.clips;
    const standing = idle.pose(0);
    for (const [key, dirs, count] of [
        ['walk', 16, 24], ['run', 16, 20], ['stretch', 16, 1],
        ['pawLeft', 8, 15], ['pawRight', 8, 15], ['pawBoth', 8, 18],
        ['roll', 8, 26], ['spinFall', 8, 64],
    ]) {
        if (['walk', 'run', 'pawLeft', 'pawRight', 'pawBoth'].includes(key)) continue;
        const c = CatClips.clips[key];
        const kind = key === 'stretch' ? 18 : key === 'roll' ? 39 : 40;
        addClip(out, contracts, kind, dirs, count, key === 'roll' ? 0.64 : key === 'spinFall' ? 2.2 : 1, c.loop, (d, f, n) => {
            const yaw = dirs === 1 ? -Math.PI / 4 : TAU * d / dirs;
            const t = f / (c.loop ? n : Math.max(1, n - 1));
            const pose = key === 'stretch' ? CatClips.stretchAt(t, 24) : c.pose(t, yaw);
            pose.root.yaw += yaw;
            recordFrame(out, pose, 'black', undefined, {});
        });
    }
    addClip(out, contracts, 19, 16, 37, 1, true, (d, f, n) => {
        const yaw = TAU * d / 16;
        const pose = CatPose.make(standing);
        const sway = -Math.cos(Math.PI * f / (n - 1));
        pose.tail.side += 0.18 * sway;
        pose.tail.curlSide += 0.34 * sway;
        pose.root.yaw += yaw;
        recordFrame(out, pose, 'black', undefined, {});
    });
    for (const [name, kind, stride] of [['slowWalk', 20, 0.55], ['lastStep', 21, 0.22]]) {
        addClip(out, contracts, kind, 16, 16, 1, true, (d, f, n) => {
            const yaw = TAU * d / 16;
            const pose = CatPose.lerp(standing, walk.pose(f / n, yaw), stride);
            if (name === 'lastStep') Object.assign(pose.tail, standing.tail);
            pose.root.yaw += yaw;
            recordFrame(out, pose, 'black', undefined, {});
        });
    }
    for (const [name, kind, gait, stride, count] of [
        ['pushLastStep', 22, walk, 0.22, 12],
        ['pushSlowWalk', 23, walk, 0.55, 16],
        ['pushWalk', 24, walk, 1, 20],
        ['pushRun', 25, run, 1, 20],
    ]) {
        addClip(out, contracts, kind, 16, count, 1, true, (d, f, n) => {
            const yaw = TAU * d / 16;
            const phase = f / n;
            const pose = CatClips.stretchAt(phase, 24);
            const step = gait.pose(phase, yaw);
            for (const leg of ['legBL', 'legBR']) {
                const foot = step[leg];
                pose[leg].y += stride * foot.y;
                pose[leg].z += 0.85 * stride * (foot.z - standing[leg].z);
                pose[leg].curl += stride * foot.curl;
            }
            pose.pelvis.y += 0.45 * stride * (step.pelvis.y - standing.pelvis.y);
            pose.root.yaw += yaw;
            recordFrame(out, pose, 'black', undefined, {});
        });
    }
    void lieDown; void sleep; void wake; void ease;
    const clips = collectClips(out).sort((a, b) => a.kind - b.kind);
    return { clips };
}

function extractClassicForSkin({ upstream, contracts, classicTable }, skin, variant) {
    const useUpstreamRig = skin.rig === 'upstream' && !!(upstream.upstreamAnim && upstream.upstreamAnim.CatClips);
    const clipRig = useUpstreamRig ? upstream.upstreamAnim : upstream;
    const { CatClips } = clipRig;
    const out = { frames: [], clipFrames: [] };
    const recordFrame = makeRecorder(upstream, clipRig);
    const prevAnimal = CatClips.animal;
    if (variant && variant.animal) CatClips.animal = variant.animal;
    try {
        for (const row of classicTable) {
            const key = row.key;
            const contractIndex = contracts.findIndex(c => c.id === `clip.${key}`);
            if (contractIndex < 0) throw new Error(`classic clip "${key}" has no clip.${key} contract`);
            const c = CatClips.clips[key];
            if (!c || typeof c.pose !== 'function') throw new Error(`CatClips.clips.${key} missing`);
            addClip(out, contracts, contractIndex, row.dirs, row.count, row.duration, row.loop, (d, f, n) => {
                const yaw = row.dirs === 1 ? -Math.PI / 4 : TAU * d / row.dirs;
                const t = f / (c.loop ? n : n - 1);
                const pose = key === 'stretch' ? CatClips.stretchAt(t, 24) : c.pose(t, yaw);
                pose.root.yaw += yaw;
                if (key === 'sleep') pose.fx.phase = t;
                if (variant && variant.stylePose && upstream.skinsModule && upstream.skinsModule.stylePose)
                    upstream.skinsModule.stylePose(skin.coat, key, t, pose);
                recordFrame(out, pose, 'black', undefined, {});
            });
        }
    } finally {
        CatClips.animal = prevAnimal;
    }
    return collectClips(out).sort((a, b) => a.kind - b.kind);
}

function extractBreedCoat({ upstream, contracts }, skin) {
    const { CatClips, CatPose } = upstream;
    const silverRest = upstream.silverRest;
    const breedRest = upstream.breedRest;
    if (!silverRest || !breedRest) throw new Error('upstream VM did not expose silverRest/breedRest');
    const out = { frames: [], clipFrames: [] };
    const recordFrame = makeRecorder(upstream);
    const ease = t => t * t * (3 - 2 * t);
    const { idle } = CatClips.clips;
    const standing = idle.pose(0);
    const coat = skin.coat;
    const record = (owner, kind, dirs, count, duration, loop, emit) => {
        void owner;
        addClip(out, contracts, kind, dirs, count, duration, loop, (d, f, n) => emit(d, f, n));
    };
    const seatedSource = ((breedRest && breedRest[coat]) || silverRest).sit;
    const recordRest = (owner, kind, source, from = 0, to = 1, seconds = source.duration) => {
        const count = seconds ? Math.max(2, Math.round(seconds * (source.loop ? 10 : 30)) + (source.loop ? 0 : 1)) : 1;
        record(owner, kind, 1, count, seconds || 0, !!source.loop, (_, f, n) => {
            const t = count === 1 ? 0 : from + (to - from) * f / (source.loop ? n : n - 1);
            const adjust = source.adjustTail ? source.adjustTail(t, restYaw)
                : kind === 27 ? (tail, radius) => silverRest.restTail(tail, radius, undefined, ease(t))
                    : silverRest.restTail;
            const pose = source.pose(t, restYaw);
            pose.root.yaw += restYaw;
            const board = source.board ? (source.board(t) ?? 0) : 0;
            const height = typeof source.height === 'function' ? source.height(t) : (source.height ?? 0);
            pose.shadow.alpha *= (source.shadow ? source.shadow(t) : undefined) ?? 1 - board;
            recordFrame(out, pose, coat, adjust, { board, height, fold: 0 });
        });
    };
    const breed = breedRest[coat];
    record(coat, 28, 1, 85, 15, true, (_, f, n) => {
        const t = f / (n - 1);
        const pose = seatedSource.pose(t, restYaw);
        const blend = ease(Math.min(1, t / 0.055, (1 - t) / 0.055));
        const sway = t === 1 ? 0 : Math.sin(TAU * t) * blend;
        pose.head.roll += 0.26 * sway;
        pose.head.yaw += 0.11 * sway;
        pose.head.pitch -= 0.04 * Math.abs(sway);
        pose.root.yaw += restYaw;
        recordFrame(out, pose, coat, silverRest.restTail, {});
    });
    const { frontSeconds, slowFrontSeconds, holdSeconds, rearHoldStart } = silverRest.wakeTiming;
    const bakeWake = (suffix, fast, slow, owner) => {
        const suffixIndex = Number(suffix);
        recordRest(owner, 56 + suffixIndex, fast, 0, frontSeconds / fast.duration, frontSeconds);
        const fastAfter = fast.duration - frontSeconds - holdSeconds;
        const slowAfter = slow.duration - slowFrontSeconds - holdSeconds;
        recordRest(owner, 59 + suffixIndex, fast, 1 - fastAfter / fast.duration, 1, fastAfter);
        const rearFrom = 1 - slowAfter / slow.duration;
        const rearPeak = rearFrom + rearHoldStart / slow.duration;
        const rearRelease = rearPeak + holdSeconds / slow.duration;
        recordRest(owner, 62 + suffixIndex, slow, rearFrom, rearPeak, rearHoldStart);
        recordRest(owner, 65 + suffixIndex, slow, rearRelease, 1, slowAfter - rearHoldStart - holdSeconds);
    };
    if (breed) {
        const listKeys = [
            ['sitDown', 27], ['lieDown', 29], ['prone', 41], ['lookLeft', 42], ['lookRight', 43],
            ['doze', 32], ['followFromSit', 46], ['followFromProne', 47], ['jumpAfterWake', 49],
        ];
        for (const [name, kind] of listKeys) {
            if (name === 'jumpAfterWake' && !breed.jumpAfterWake) continue;
            recordRest(coat, kind, breed[name], 0, 1, breed[name].duration);
        }
        const onRestSurface = breed.perched ?? (source => source);
        for (const [i, state] of breed.cycle.entries()) {
            recordRest(coat, 50 + i, onRestSurface(state.sleep), 0, 1, state.sleep.duration);
            recordRest(coat, 53 + i, onRestSurface(state.turn), 0, 1, state.turn.duration);
            const board = breed.perched ? { board: () => 1 } : {};
            bakeWake(String(i),
                onRestSurface({ ...silverRest.wakeClip(state.base, state.phase, false, coat), ...board }),
                onRestSurface({ ...silverRest.wakeClip(state.base, state.phase, true, coat), ...board }), coat);
        }
        const clips = collectClips(out).sort((a, b) => a.kind - b.kind);
        return { clips };
    }
    const silverKeys = [
        ['sitDown', 27], ['lieDown', 29], ['prone', 41], ['lowerChin', 44], ['chinDown', 45],
        ['doze', 32], ['sleep', 50], ['curlUp', 53], ['curledSleep', 51], ['rollOnBack', 54],
        ['sleepOnBack', 52], ['rollToProne', 55], ['followFromSit', 46], ['followFromProne', 47],
        ['followFromChinDown', 48],
    ];
    for (const [name, kind] of silverKeys) {
        recordRest(coat, kind, silverRest[name], 0, 1, silverRest[name].duration);
    }
    for (const [suffix, idx] of [['Prone', '0'], ['Curl', '1'], ['Back', '2']]) {
        bakeWake(idx, silverRest['wakeFrom' + suffix], silverRest['slowWakeFrom' + suffix], coat);
    }
    const clips = collectClips(out).sort((a, b) => a.kind - b.kind);
    return { clips };
}

function extractRestCoat(args, skin) {
    const { upstream, contracts } = args;
    const { CatRig, CatClips, CatPose } = upstream;
    if (['silver', 'devon', 'longhair'].includes(skin.coat)) {
        return extractBreedCoat(args, skin);
    }
    if (skin.coat !== 'black' && skin.coat !== 'orange') {
        // Other coats use the shared classic + shared rest clips only.
        return { clips: [] };
    }
    if (skin.animal !== 'cat' || skin.rig !== 'local') {
        throw new Error(`skin ${skin.key}: only local cat skins are supported in this rest-clip slice`);
    }
    const out = { frames: [], clipFrames: [] };
    const recordFrame = makeRecorder(upstream);
    const ease = t => t * t * (3 - 2 * t);
    const { idle, walk, run, sit, lieDown, sleep, wake } = CatClips.clips;
    const standing = idle.pose(0);
    const seated = sit.pose(0);
    const coat = skin.coat;
    const record = (owner, kind, dirs, count, duration, loop, emit) => {
        void owner;
        addClip(out, contracts, kind, dirs, count, duration, loop, (d, f, n) => emit(d, f, n));
    };
    const drawPose = (pose, yaw, proneDetail = 0, adjustTail, board = 0, height = 0) => {
        pose.root.yaw += yaw;
        recordFrame(out, pose, coat, adjustTail, {
            board: board || 0, height: height || 0, fold: proneDetail || 0,
        });
    };

    record(coat, 26, 1, 96, 2.1, false, (_, f, n) => {
        const t = f / (n - 1);
        const path = ease(t);
        const yaw = restYaw + TAU * path;
        const stride = ease(Math.min(1, t / 0.12, (1 - t) / 0.12));
        drawPose(CatPose.lerp(standing, walk.pose((path * 3) % 1, yaw), stride), yaw);
    });
    record(coat, 27, 1, 16, 0.45, false, (_, f, n) => {
        const t = f / (n - 1);
        drawPose(CatPose.lerp(lieDown.pose(0.28 * t, restYaw), seated, ease(t)), restYaw);
    });

    const tailHeadings = tail => tail.slice(1).map((point, i) =>
        Math.atan2(point.x - tail[i].x, point.z - tail[i].z));
    const tailStep = CatRig.DIM.tailLen / CatRig.DIM.tailN;
    const moveTailPoint = (point, prev, height, heading) => {
        const reach = Math.sqrt(Math.max(0.05, tailStep ** 2 - (height - prev.y) ** 2));
        point.x = prev.x + reach * Math.sin(heading);
        point.y = height;
        point.z = prev.z + reach * Math.cos(heading);
    };
    const bendTailTip = (tail, amount) => {
        if (!amount) return;
        const headings = tailHeadings(tail);
        const fixed = Math.floor(tail.length / 2);
        for (let i = fixed + 1; i < tail.length; i++) {
            const tip = ease((i - fixed) / (tail.length - 1 - fixed));
            moveTailPoint(tail[i], tail[i - 1], tail[i].y, headings[i - 1] + amount * tip);
        }
    };
    const sitSway = t => {
        const blend = ease(Math.min(1, t / 0.055, (1 - t) / 0.055));
        return t === 1 ? 0 : Math.sin(TAU * t) * blend;
    };
    const tiltSeatedHead = (pose, sway) => {
        pose.head.roll += 0.26 * sway;
        pose.head.yaw += 0.11 * sway;
        pose.head.pitch -= 0.04 * Math.abs(sway);
    };
    record(coat, 28, 1, 85, 15, true, (_, f, n) => {
        const t = f / (n - 1);
        const sway = sitSway(t);
        const pose = CatPose.make(seated);
        tiltSeatedHead(pose, sway);
        pose.root.yaw += restYaw;
        recordFrame(out, pose, coat, tail => bendTailTip(tail, 0.66 * sway), {});
    });

    const sleepFrames = 10, lieDownFrames = 32, turnFrames = 52;
    const sleeping = sleep.pose(0);
    Object.assign(sleeping.pelvis, { x: 11, y: 12, z: -11 });
    Object.assign(sleeping.chest, { x: -5, y: 11.5, z: 1 });
    Object.assign(sleeping.head, { x: 4, y: 12.5, z: 15, yaw: 1.05, pitch: 0.30, roll: 0.30 });
    Object.assign(sleeping.legFL, { x: 11, y: 0, z: 8, curl: 1 });
    Object.assign(sleeping.legFR, { x: -3, y: 0, z: 11, curl: 1 });
    Object.assign(sleeping.legBL, { x: 16, y: 0, z: 1, curl: 0.9 });
    Object.assign(sleeping.legBR, { x: 1, y: 0, z: -7, curl: 0.9 });
    Object.assign(sleeping.tail, { lift: -0.22, side: 1.55, curlSide: 2.5 });

    const lying = lieDown.pose(0.55, restYaw);
    Object.assign(lying.pelvis, { x: 0, y: 12, z: -18 });
    Object.assign(lying.chest, { x: 0, y: 13.5, z: 10 });
    Object.assign(lying.head, { x: 0, y: 31, z: 24, yaw: 0.15, pitch: 0.09, roll: 0.04 });
    Object.assign(lying.legFL, { x: 9, y: 0, z: 49, curl: 0 });
    Object.assign(lying.legFR, { x: -9, y: 0, z: 44, curl: 0 });
    Object.assign(lying.legBL, { x: 14, y: 0, z: -15, curl: 0.78 });
    Object.assign(lying.legBR, { x: -11, y: 0, z: -18, curl: 0.82 });
    Object.assign(lying.tail, { lift: -0.35, side: 0.64, curlUp: 0, curlSide: 1.18 });
    lying.eyes.open = 0.9;
    if (coat === 'black') {
        lying.root.yaw = -0.12;
        Object.assign(lying.pelvis, { y: 13 });
        Object.assign(lying.chest, { y: 14, z: 8 });
        Object.assign(lying.head, { y: 33, z: 18, pitch: 0 });
        Object.assign(lying.legFL, { x: 6, z: 8, curl: 1 });
        Object.assign(lying.legFR, { x: -6, z: 10, curl: 1 });
        lying.legBL.x = 13;
    }
    const bellyUp = CatPose.make(sleeping);
    Object.assign(bellyUp.root, { roll: 2.88, yaw: -Math.PI / 4 - 0.14, pivotY: 13, y: 1.5 });
    Object.assign(bellyUp.pelvis, { x: 0, y: 13, z: -27 });
    Object.assign(bellyUp.chest, { x: 0, y: 14, z: 12 });
    Object.assign(bellyUp.head, { x: -4, y: 8, z: 34, yaw: 0.2, pitch: -0.22, roll: -0.7 });
    Object.assign(bellyUp.legFL, { x: 11, y: -17, z: 14, curl: 1 });
    Object.assign(bellyUp.legFR, { x: -10, y: -20, z: 20, curl: 0.95 });
    Object.assign(bellyUp.legBL, { x: 18, y: -12, z: -19, curl: 0.7 });
    Object.assign(bellyUp.legBR, { x: -22, y: -10, z: -29, curl: 0.6 });
    Object.assign(bellyUp.tail, { lift: 0.02, side: -1.1, curlSide: 1.3 });

    const restTailHeadings = pose => {
        CatRig.coat = coat;
        const oriented = CatPose.make(pose);
        oriented.root.yaw += restYaw;
        return tailHeadings(CatRig.solve(oriented).tail);
    };
    const curledTail = restTailHeadings(sleeping), flatTail = restTailHeadings(bellyUp);
    const settleTail = (weight, roll, prone = 0) => {
        return (tail, radius) => {
            if (weight === 0) return;
            const headings = roll === undefined ? tailHeadings(tail) : curledTail.map((angle, i) =>
                angle + (flatTail[i] - angle) * roll);
            tail[0].y -= 8.5 * weight * prone;
            const startY = tail[0].y;
            for (let i = 1; i < tail.length; i++) {
                const prev = tail[i - 1], point = tail[i], floor = radius(i) + 0.6 - 0.38 * prone;
                const height = floor + (startY - floor) * (1 - ease(Math.min(1, i / (8 - 4.5 * prone))));
                const y = point.y + (height - point.y) * weight;
                const along = (i - 1) / (tail.length - 2);
                const heading = headings[i - 1];
                const reverse = 2 * CatPose.wrap(headings[0] - heading);
                const bend = prone * weight * (reverse - 0.12 - 0.24 * Math.sin(TAU * along) + 0.18 * ease(along));
                moveTailPoint(point, prev, y, heading + bend);
            }
        };
    };
    const sleepTail = settleTail(1);
    const proneTail = settleTail(1, undefined, 1);
    const earFlick = t => ease(Math.min(1, t / 0.24, (1 - t) / 0.54));
    const earPose = (side, t) => {
        const flick = earFlick(Math.min(1, t / 0.45));
        const pose = CatPose.make(lying);
        pose[side].pitch += 0.27 * flick;
        pose[side].splay += 0.35 * flick;
        pose.eyes.open -= 0.30 * flick;
        return pose;
    };
    const earTail = (side, t) => (tail, radius) => {
        proneTail(tail, radius);
        const tailPhase = Math.max(0, 2 * t - 1);
        bendTailTip(tail, side * 0.43 * earFlick(tailPhase));
    };
    const forelegsLowered = CatPose.make(lying);
    Object.assign(forelegsLowered.pelvis, { y: 25, z: -18 });
    Object.assign(forelegsLowered.chest, { y: 16, z: 8 });
    Object.assign(forelegsLowered.head, { y: 35, z: 20 });
    const reaching = coat === 'black' ? standing : CatPose.lerp(standing, lying, 0.8);
    Object.assign(forelegsLowered.legFL, reaching.legFL);
    Object.assign(forelegsLowered.legFR, reaching.legFR);
    Object.assign(forelegsLowered.legBL, standing.legBL);
    Object.assign(forelegsLowered.legBR, standing.legBR);
    const sleepPose = (base, phase) => {
        const pose = CatPose.make(base);
        pose.fx.phase = phase / 3;
        return pose;
    };
    const lieDownPose = t => {
        if (t < 0.48) return CatPose.lerp(standing, forelegsLowered, ease(t / 0.48));
        return CatPose.lerp(forelegsLowered, lying, ease((t - 0.48) / 0.52));
    };
    const dozePose = t => {
        const pose = CatPose.lerp(lying, sleeping, ease(t));
        pose.fx.zzz = ease(Math.max(0, (t - 0.55) / 0.45));
        return pose;
    };
    const turnPose = t => {
        const pose = CatPose.lerp(sleeping, bellyUp, ease(t));
        const shift = Math.sin(Math.PI * t) ** 2;
        pose.root.x += 5 * shift;
        pose.root.pivotY += 1.5 * shift;
        pose.legFL.x -= 3 * shift; pose.legFR.x += 3 * shift;
        pose.legFL.y += 4 * shift; pose.legFR.y += 4 * shift;
        return pose;
    };
    const bedtimeClips = [
        ['lieDown', 29, lieDownFrames, lieDownPose, false,
            t => ease(Math.max(0, (t - 0.72) / 0.28)),
            t => settleTail(ease(Math.max(0, (t - 0.48) / 0.52)), undefined, 1)],
        ['earFlickLeft', 30, 19, t => earPose('earL', t), false, () => 1, t => earTail(1, t)],
        ['earFlickRight', 31, 19, t => earPose('earR', t), false, () => 1, t => earTail(-1, t)],
        ['doze', 32, 27, dozePose, false, t => 1 - ease(t),
            t => settleTail(1, undefined, 1 - ease(t))],
        ['sleep', 33, sleepFrames, t => sleepPose(sleeping, t), true, null, () => sleepTail],
        ['sleepTurn', 34, turnFrames, turnPose, false, null, t => settleTail(1, ease(t))],
        ['sleepOnBack', 35, sleepFrames, t => sleepPose(bellyUp, t), true, null, () => sleepTail],
    ];
    for (const [name, kind, count, poseAt, loop, foldAt, tailAt] of bedtimeClips) {
        record(coat, kind, 1, count, loop ? 1 : name === 'lieDown' ? 1.45 : name === 'doze' ? 1.1 : name === 'sleepTurn' ? 2.1 : name.startsWith('ear') ? 0.6 : 1, loop, (_, f, n) => {
            const t = f / (loop ? n : n - 1);
            drawPose(poseAt(t), restYaw, foldAt ? foldAt(t) ?? 0 : 0, tailAt ? tailAt(t) : undefined);
        });
    }
    const rise = wake.pose(0.36, restYaw);
    const frontStretch = wake.pose(0.60, restYaw);
    frontStretch.pelvis.y = 43; frontStretch.pelvis.z = -24;
    frontStretch.chest.y = 7; frontStretch.chest.z = 17;
    frontStretch.head.y = 16; frontStretch.head.z = 34; frontStretch.head.pitch = -0.38;
    frontStretch.legFL.z = 49; frontStretch.legFR.z = 46;
    frontStretch.legBL.z = -23; frontStretch.legBR.z = -22;
    for (const [kind, initial] of [[36, sleeping], [37, bellyUp]]) {
        record(coat, kind, 1, 76, 1.5, false, (_, f, n) => {
            const t = f / (n - 1);
            let pose;
            if (t < 0.32) {
                const u = ease(t / 0.32);
                pose = CatPose.lerp(initial, rise, u);
                if (initial === bellyUp) {
                    const tuck = Math.sin(Math.PI * u);
                    pose.legFL.z += 7 * tuck; pose.legFR.z += 5 * tuck; pose.head.y += 4 * tuck;
                }
            } else if (t < 0.64) {
                pose = CatPose.lerp(rise, frontStretch, ease((t - 0.32) / 0.32));
            } else {
                pose = CatPose.lerp(frontStretch, standing, ease(Math.max(0, (t - 0.80) / 0.20)));
            }
            const adjustTail = t < 0.32 ? settleTail(1 - ease(t / 0.32)) : undefined;
            drawPose(pose, restYaw, 0, adjustTail);
        });
    }
    record(coat, 38, 1, 48, 2.7, false, (_, f, n) => {
        const t = f / (n - 1);
        const pose = idle.pose(0);
        const reach = ease(Math.min(1, t / 0.42, (1 - t) / 0.38));
        for (const leg of ['legBL', 'legBR']) pose[leg].z -= 24 * reach;
        pose.pelvis.y -= 8 * reach; pose.pelvis.z += reach;
        pose.chest.y -= 1.5 * reach; pose.chest.z += 7 * reach;
        pose.head.y -= 2 * reach; pose.head.z += 7 * reach; pose.head.pitch -= 0.08 * reach;
        pose.tail.lift -= 0.2 * reach; pose.tail.side += 0.32 * reach;
        drawPose(pose, restYaw);
    });

    void walk; void run; void sit; void lieDown; void sleep; void wake;
    const clips = collectClips(out).sort((a, b) => a.kind - b.kind);
    return { clips };
}

function extractSkinSpecs(upstream, skin) {
    const useUpstreamRig = skin.rig === 'upstream' && !!(upstream.upstreamAnim && upstream.upstreamAnim.CatRig);
    const rig = useUpstreamRig ? upstream.upstreamAnim.CatRig : upstream.CatRig;
    const coat = rig.COATS[skin.coat];
    if (!coat) throw new Error(`skin ${skin.key}: coat "${skin.coat}" not found`);
    // CatRig.solve selects the animal via the coat's optional `animal` field,
    // not via the clip skin's base animal (e.g. panda clips use cat animation but
    // panda skeleton dimensions). Store the resolved animal spec in SPECS.
    const coatAnimal = coat.animal || skin.coat;
    const animalName = rig.ANIMALS[coatAnimal] ? coatAnimal : skin.animal;
    const animal = rig.ANIMALS[animalName];
    if (!animal) throw new Error(`skin ${skin.key}: animal "${animalName}" not found`);
    return {
        animalName,
        coatName: skin.coat,
        animal: toPlainData(animal),
        coat: toPlainData(coat),
    };
}

module.exports = {
    HOOK_NAMES,
    SKIN_HOOK_FAMILY,
    parseContracts,
    parseClassicTable,
    detectHooks,
    resolveSkinMeta,
    buildHookPrograms,
    extractShared, extractClassicForSkin,
    extractRestCoat,
    extractSkinSpecs,
};
