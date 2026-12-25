import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {Core} from 'ttw/web/core.js';
import {KIND, STATE, readState, readVar, unsupported} from 'ttw/web/host.js';

const require = createRequire(import.meta.url);

const makeProject = () => ({
    targets: [
        {
            isStage: true,
            name: 'Stage',
            variables: {v: ['my variable', 0]},
            lists: {l: ['my list', [1, 'a', true]]},
            broadcasts: {},
            blocks: {},
            comments: {},
            currentCostume: 0,
            costumes: [{name: 'c', assetId: '0', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0}],
            sounds: [],
            volume: 100,
            layerOrder: 0
        },
        {
            isStage: false,
            name: 'Sprite1',
            variables: {},
            lists: {},
            broadcasts: {},
            blocks: {
                hat: {
                    opcode: 'event_whenflagclicked', next: 'set', parent: null,
                    inputs: {}, fields: {}, shadow: false, topLevel: true, x: 0, y: 0
                },
                set: {
                    opcode: 'data_setvariableto', next: 'move', parent: 'hat',
                    inputs: {VALUE: [1, [10, 'hello']]}, fields: {VARIABLE: ['my variable', 'v']},
                    shadow: false, topLevel: false
                },
                move: {
                    opcode: 'motion_gotoxy', next: null, parent: 'set',
                    inputs: {X: [1, [4, '12']], Y: [1, [4, '-34']]}, fields: {},
                    shadow: false, topLevel: false
                }
            },
            comments: {},
            currentCostume: 0,
            costumes: [{name: 'c', assetId: '0', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0}],
            sounds: [],
            volume: 50,
            layerOrder: 1,
            visible: true,
            x: 1,
            y: 2,
            size: 100,
            direction: 45,
            draggable: true,
            rotationStyle: 'left-right'
        }
    ],
    monitors: [],
    extensions: [],
    meta: {semver: '3.0.0'}
});

const load = async project => {
    const module = await WebAssembly.compile(fs.readFileSync(require.resolve('ttw/dist/ttw.wasm')));
    const core = await Core.load(module, new TextEncoder().encode(JSON.stringify(project)), {});
    core.rt.set_skin(0, 10, 10, 5, 5, 1, 1);
    core.rt.set_skin(1, 10, 10, 5, 5, 1, 1);
    core.rt.ready();
    return core;
};

test('state layout matches the engine', async () => {
    const core = await load(makeProject());
    const [stage, sprite] = readState(core);
    assert.equal(STATE.length, Object.keys(sprite).length);
    assert.equal(stage.sprite, 0);
    assert.equal(sprite.x, 1);
    assert.equal(sprite.y, 2);
    assert.equal(sprite.direction, 45);
    assert.equal(sprite.volume, 50);
    assert.equal(sprite.style, 1);
    assert.equal(sprite.draggable, 1);
    assert.equal(sprite.penSize, 1);
    assert.equal(sprite.penB, 1);
    assert.equal(sprite.think, 0);
});

test('runs scripts and keeps types of values', async () => {
    const core = await load(makeProject());
    assert.deepEqual(core.info.vars.map(i => i[0]), ['v', 'l']);
    assert.deepEqual(readVar(core, 1), [1, 'a', true]);
    core.rt.green_flag();
    core.rt.step();
    assert.equal(readVar(core, 0), 'hello');
    let sprite = readState(core)[1];
    assert.equal(sprite.x, 12);
    assert.equal(sprite.y, -34);
    core.rt.set_state(sprite.ptr, KIND.x, 99);
    sprite = readState(core)[1];
    assert.equal(sprite.x, 99);
    assert.equal(core.rt.thread_count(), 0);
});

test('finds blocks that need scratch-vm', () => {
    const project = makeProject();
    assert.deepEqual(unsupported(project), []);
    project.targets[1].blocks.x = {opcode: 'music_restForBeats', inputs: {}, fields: {}, shadow: false};
    assert.deepEqual(unsupported(project), ['music_restForBeats']);
});
