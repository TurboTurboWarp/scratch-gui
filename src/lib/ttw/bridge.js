import sb3 from 'scratch-vm/src/serialization/sb3';
import {KIND, STYLES, readState, readVar, unsupported} from 'ttw/web/host.js';
import {Pacer} from 'ttw/web/pace.js';
import log from '../log';
import {Session, Screen, warmUpEngine} from './session';

/**
 * @fileoverview
 * Runs projects using https://github.com/TurboTurboWarp/1 (ttw) instead of scratch-vm and scratch-render.
 *
 * ttw is a compiler and a player: it doesn't know how to edit or save projects. So scratch-vm continues to own the
 * project, and ttw takes over from when the green flag is clicked:
 *  - "session" exists: ttw runs scripts and draws the stage. scratch-vm runs no scripts except monitors. The values in
 *    scratch-vm (variables, sprite position, ...) are kept up to date so the editor continues to work.
 *  - "session" is null: scratch-vm and scratch-render do everything like usual. This is the case before the green flag,
 *    after the project is edited while not running, and in projects that use something ttw doesn't support.
 *    Meanwhile the next session is compiled and optimized in the background so that the green flag can use it right away.
 * release() goes from the first to the second without visible changes.
 */

const EFFECTS = ['color', 'fisheye', 'whirl', 'pixelate', 'mosaic', 'brightness', 'ghost'];

/** Built-in extensions that have no effect on projects that don't use their blocks. */
const HARMLESS_EXTENSIONS = new Set(['pen', 'music', 'tw', 'text2speech', 'translate', 'makeymakey']);

/** Give up on a session after this many consecutive frames with errors */
const MAX_ERRORS = 30;

/** Wait for this many milliseconds without edits before compiling in the background. */
const PREPARE_DELAY = 1000;

/** How long to rehearse, in milliseconds. After an edit is shorter as it happens a lot more often. */
const REHEARSE_LOADED = 1500;
const REHEARSE_EDITED = 500;

/**
 * @param {object} options Same format as runtime._generateAllProjectOptions()
 * @returns {string} Text for a comment that ttw will read options from
 */
const stringifyOptions = options => {
    // Infinity isn't JSON, but ttw and scratch-vm both allow it here.
    const text = JSON.stringify(options, (key, value) => (value === Infinity ? '\u0000inf' : value));
    return `${text.replace(/"\\u0000inf"/g, 'Infinity')} // _twconfig_`;
};

/**
 * @param {object} project project.json. Modified in place.
 * @param {object} options Same format as runtime._generateAllProjectOptions()
 */
const applyOptions = (project, options) => {
    const stage = project.targets.find(i => i.isStage);
    // The settings that are active right now can be different from the ones stored in the project.
    stage.comments = {
        config: {blockId: null, x: 0, y: 0, width: 0, height: 0, minimized: true, text: stringifyOptions(options)}
    };
};

/**
 * @param {RenderedTarget} target scratch-vm target
 * @param {object[]} costumes The target's costumes when it was compiled
 * @returns {object} The things that can be changed from either side
 */
const readTarget = (target, costumes) => {
    const result = {
        volume: target.volume,
        costume: costumes.indexOf(target.sprite.costumes_[target.currentCostume])
    };
    if (!target.isStage) {
        result.x = target.x;
        result.y = target.y;
        result.direction = target.direction;
        result.size = target.size;
        result.visible = target.visible;
        result.style = STYLES.indexOf(target.rotationStyle);
        result.draggable = target.draggable;
    }
    return result;
};

const writeTarget = (target, costumes, key, value) => {
    if (key === 'costume') {
        // Costumes could've been added, removed, or moved since the project was compiled
        const index = target.sprite.costumes_.indexOf(costumes[value]);
        if (index !== -1) target.currentCostume = index;
    } else if (key === 'style') {
        target.rotationStyle = STYLES[value];
    } else {
        target[key] = value;
    }
};

const normalizeRow = (row, key) => (
    key === 'visible' || key === 'draggable' ? row[key] !== 0 : row[key]
);

class Bridge {
    constructor (vm) {
        this.vm = vm;
        this.runtime = vm.runtime;
        /** The project currently controlled by ttw, if any. */
        this.session = null;
        /** A compiled project that has not been started yet, if any. */
        this.prepared = null;
        /** Timer for compiling in the background after an edit */
        this.prepareTimer = null;
        /** How long the last prepare() took, in milliseconds */
        this.prepareTime = 0;
        /** Incremented to cancel asynchronous operations */
        this.token = 0;
        /** True when waiting for the project to compile after the green flag was clicked */
        this.pending = false;
        /** True if the project was edited since session or prepared were compiled */
        this.dirty = false;
        /** True if this project does not work in ttw. Cleared when the project changes. */
        this.blocked = false;
        /** The last reason why a project did not work in ttw */
        this.blockMessage = '';
        /** True while we are doing things that should not be considered an edit */
        this.updating = false;
        this.paused = false;
        /** When interpolating, progress in the current frame from 0 to 1. */
        this.progress = null;
        this.errors = 0;
        this.screen = null;
        this.mirror = null;
        this.original = {};
        /** Decides when to step and draw while there is a session, in sync with the display. */
        this.pacer = new Pacer({
            step: () => this.runtime._step(),
            draw: progress => {
                this.progress = progress;
                try {
                    this.vm.renderer.draw();
                } finally {
                    this.progress = null;
                }
            },
            behind: () => (this.screen ? this.screen.renderer.behind() : 0)
        });
        this._install();
        warmUpEngine();
    }

    get active () {
        return this.session !== null;
    }

    _install () {
        const {vm, runtime} = this;
        const replace = (object, name, implementation) => {
            const original = object[name];
            this.original[name] = original.bind(object);
            object[name] = implementation;
        };

        replace(runtime, 'greenFlag', () => this.greenFlag());
        replace(runtime, 'stopAll', () => this.stopAll());
        replace(runtime, '_step', () => this.step());
        replace(runtime, 'startHats', (...args) => (
            // ttw starts its own hats
            this.session ? [] : this.original.startHats(...args)
        ));
        replace(runtime, 'toggleScript', (...args) => {
            this.release();
            return this.original.toggleScript(...args);
        });
        replace(runtime, 'dispose', () => {
            this.discard();
            this.original.dispose();
        });
        replace(vm, 'toJSON', (...args) => {
            this.pull();
            return this.original.toJSON(...args);
        });

        const {frameLoop} = runtime;
        const startLoop = frameLoop.start.bind(frameLoop);
        const stopLoop = frameLoop.stop.bind(frameLoop);
        frameLoop.start = () => {
            if (!this.session) {
                startLoop();
                return;
            }
            const {framerate, interpolation} = frameLoop;
            frameLoop.running = true;
            runtime.currentStepTime = 1000 / (framerate || 60);
            this.pacer.start(framerate, {smooth: interpolation, clock: this.session.core.info.clock});
        };
        frameLoop.stop = () => {
            this.pacer.stop();
            stopLoop();
        };

        const {keyboard, mouse} = runtime.ioDevices;
        const keyboardPostData = keyboard.postData.bind(keyboard);
        keyboard.postData = data => {
            keyboardPostData(data);
            if (this.session && !this.paused) this._forwardKey(data);
        };
        const mousePostData = mouse.postData.bind(mouse);
        mouse.postData = data => {
            mousePostData(data);
            if (this.session && !this.paused) this._forwardMouse(data);
        };

        runtime.on('ANSWER', answer => {
            if (this.session && this.session.question !== null) this.session.answer(answer);
        });
        runtime.on('PROJECT_LOADED', () => {
            this.blocked = false;
            // Costumes, monitors, etc. are finalized after this event
            const token = ++this.token;
            setTimeout(() => {
                if (token === this.token) this.prepare(REHEARSE_LOADED);
            });
        });
        const changed = () => {
            if (this.updating) return;
            this.dirty = true;
            this.blocked = false;
            this._prepareSoon();
        };
        for (const event of [
            'PROJECT_CHANGED',
            'RUNTIME_OPTIONS_CHANGED',
            'COMPILER_OPTIONS_CHANGED',
            'FRAMERATE_CHANGED'
        ]) {
            runtime.on(event, changed);
        }
        runtime.on('STAGE_SIZE_CHANGED', () => {
            changed();
            this.release();
        });
        runtime.on('PROJECT_RUN_START', () => {
            // scratch-vm ran a script, so what we compiled earlier has outdated values
            if (!this.session) this.dirty = true;
        });
        runtime.on('PROJECT_RUN_STOP', () => this._prepareSoon());
        // Events from the pause addon
        runtime.on('RUNTIME_PAUSED', () => this._setPaused(true));
        runtime.on('RUNTIME_UNPAUSED', () => this._setPaused(false));

        if (vm.renderer) {
            this._installRenderer(vm.renderer);
        } else {
            replace(runtime, 'attachRenderer', renderer => {
                this.original.attachRenderer(renderer);
                this._installRenderer(renderer);
            });
        }
    }

    _installRenderer (renderer) {
        const draw = renderer.draw.bind(renderer);
        renderer.draw = () => {
            if (this.session) {
                this._drawSession();
            } else {
                const willDraw = renderer.dirty;
                draw();
                if (willDraw) this._updateMirror(renderer.canvas);
            }
        };
        const extractColor = renderer.extractColor.bind(renderer);
        renderer.extractColor = (x, y, radius) => (
            this.session ? this._extractColor(x, y, radius) : extractColor(x, y, radius)
        );
        renderer.on('UseHighQualityRenderChanged', () => {
            this.dirty = true;
            this._prepareSoon();
        });
    }

    /**
     * @returns {boolean} False if the settings or environment require using scratch-vm
     */
    isSupportedEnvironment () {
        const {runtime, vm} = this;
        return Boolean(vm.renderer) &&
            runtime.compilerOptions.enabled &&
            Array.from(vm.extensionManager._loadedExtensions.keys()).every(id => HARMLESS_EXTENSIONS.has(id));
    }

    // ---- Compiling ----

    _getScreen () {
        const {stageWidth, stageHeight} = this.runtime;
        if (!this.screen || this.screen.width !== stageWidth || this.screen.height !== stageHeight) {
            if (this.screen) {
                this.vm.renderer.removeOverlay(this.screen.canvas);
                this.screen.dispose();
            }
            const screen = this.screen = new Screen(stageWidth, stageHeight);
            screen.canvas.style.display = 'none';
            screen.canvas.addEventListener('webglcontextlost', () => {
                if (this.screen !== screen) return;
                log.error('ttw: lost WebGL context');
                this.release();
                this._discardPrepared();
                this.vm.renderer.removeOverlay(screen.canvas);
                this.screen = null;
            });
            this.vm.renderer.addOverlay(screen.canvas, 'manual');
        }
        return this.screen;
    }

    /**
     * Compile the current state of the project.
     * @returns {Promise<Session>} Session that isn't active yet. Rejects if the project isn't supported.
     */
    async _compile () {
        const {runtime} = this;
        this.dirty = false;

        const project = sb3.serialize(runtime);
        const bad = unsupported(project);
        if (bad.length) {
            throw new Error(`unsupported blocks: ${bad.join(', ')}`);
        }
        const isAddonCall = block => block.opcode === 'procedures_call' &&
            runtime.getAddonBlock(block.mutation.proccode);
        if (project.targets.some(target => Object.values(target.blocks).some(isAddonCall))) {
            throw new Error('uses addon blocks');
        }
        applyOptions(project, runtime._generateAllProjectOptions());

        // This has to match the order that ttw uses for targets, costumes, and sounds
        const targets = runtime.targets.filter(i => i.isOriginal);
        targets.sort((a, b) => b.isStage - a.isStage);
        const costumes = new Map();
        const sounds = [];
        for (const {sprite} of targets) {
            for (const {asset} of sprite.costumes_) {
                if (asset) costumes.set(`${asset.assetId}.${asset.dataFormat}`, asset.data);
            }
            for (const sound of sprite.sounds) {
                const player = sprite.soundBank && sprite.soundBank.soundPlayers[sound.soundId];
                sounds.push(player ? player.buffer : null);
            }
        }
        const targetCostumes = targets.map(i => i.sprite.costumes_.slice());
        const synced = targets.map((target, i) => readTarget(target, targetCostumes[i]));
        const variables = new Map();
        for (const target of targets) {
            for (const variable of Object.values(target.variables)) {
                variables.set(variable, variable.value);
            }
        }

        const session = await Session.load({
            project,
            costumes,
            sounds,
            screen: this._getScreen(),
            audioEngine: runtime.audioEngine,
            guard: runtime.compilerOptions.warpTimer,
            now: () => this.pacer.now(),
            onAsk: question => runtime.emit('QUESTION', question),
            onCloud: index => {
                const variable = session.variables[index];
                if (variable) runtime.ioDevices.cloud.requestUpdateVariable(variable.name, variable.value);
            }
        });
        const {sprites, vars} = session.core.info;
        if (sprites.length !== targets.length || targets.some((target, i) => target.getName() !== sprites[i])) {
            throw new Error('targets do not match');
        }
        session.targets = targets;
        session.targetCostumes = targetCostumes;
        session.synced = synced;
        session.compiledValues = variables;
        // Can be undefined for variables that are used by a block but don't exist
        session.variables = vars.map(([id, , target]) => targets[target].variables[id]);
        session.sliders = new Set(
            project.monitors.filter(i => i.mode === 'slider' && i.visible).map(i => i.id)
        );
        return session;
    }

    /**
     * Compile the project ahead of time so that it can start immediately.
     * @param {number} rehearseTime How long to run it in the background, in milliseconds.
     */
    prepare (rehearseTime) {
        clearTimeout(this.prepareTimer);
        if (this.session || this.pending || this.blocked || !this.isSupportedEnvironment()) return;
        this._discardPrepared();
        const token = ++this.token;
        const start = performance.now();
        this._compile()
            .then(session => {
                this.prepareTime = performance.now() - start;
                if (token !== this.token) return;
                this.prepared = session;
                // Nothing else is using the screen, so do the slow parts of setting it up now
                session.screen.use(session.skins, session.exact);
                session.rehearse(rehearseTime);
            })
            .catch(e => {
                if (token === this.token) this._block(e);
            });
    }

    /**
     * The project was changed while it's not running. Once the user takes a break, get ready for the green flag.
     */
    _prepareSoon () {
        // Whatever was compiled before this is outdated
        this._discardPrepared();
        clearTimeout(this.prepareTimer);
        // While running, the values of variables keep changing. release() will bring us back here.
        if (this.session) return;
        // Don't get in the way of editing large projects
        const delay = Math.max(PREPARE_DELAY, this.prepareTime * 10);
        this.prepareTimer = setTimeout(() => {
            // PROJECT_RUN_STOP will bring us back here
            const isRunning = this.runtime.threads.some(thread => !thread.updateMonitor);
            if (this.dirty && !isRunning) this.prepare(REHEARSE_EDITED);
        }, delay);
    }

    _discardPrepared () {
        if (this.prepared) this.prepared.stopRehearsing();
        this.prepared = null;
    }

    _block (error) {
        const message = `ttw: using scratch-vm for this project: ${error && error.message}`;
        // We try again after every edit, but there's no need to keep repeating the same thing
        if (message !== this.blockMessage) log.warn(message);
        this.blockMessage = message;
        this.blocked = true;
        this._discardPrepared();
    }

    _canUsePrepared () {
        if (!this.prepared || this.dirty || this.prepared.screen !== this.screen) return false;
        // Some things like cloud variables can change without PROJECT_CHANGED
        for (const [variable, value] of this.prepared.compiledValues) {
            if (!Object.is(variable.value, value)) return false;
        }
        return true;
    }

    // ---- Starting and stopping ----

    greenFlag () {
        if (this.blocked || !this.isSupportedEnvironment()) {
            if (!this.blocked) log.info('ttw: using scratch-vm because of settings or extensions');
            this.release();
            this.original.greenFlag();
            return;
        }

        const token = ++this.token;
        this.pending = false;
        if (this.session && !this.dirty) {
            this._startSession();
            return;
        }
        if (!this.session && this._canUsePrepared()) {
            this._activate(this.prepared);
            this._startSession();
            return;
        }

        this._discardPrepared();
        // This must happen before compiling so that the clones are gone
        this._stopScripts();
        this.pull();
        this.pending = true;
        this._compile()
            .then(session => {
                if (token !== this.token) return;
                this.pending = false;
                if (session.screen !== this.screen) throw new Error('screen was lost');
                this._activate(session);
                this._startSession();
            })
            .catch(e => {
                if (token !== this.token) return;
                this.pending = false;
                this._block(e);
                this.release();
                this.original.greenFlag();
            });
    }

    _startSession () {
        this.errors = 0;
        // Emits events, resets timer, etc. Doesn't start any scripts as startHats() does nothing now.
        this.original.greenFlag();
        try {
            this.session.greenFlag(this.runtime.ioDevices.userData.getUsername());
        } catch (e) {
            log.error('ttw: error in green flag', e);
        }
    }

    _stopScripts () {
        if (this.session) this.session.stopAll();
        this.original.stopAll();
    }

    stopAll () {
        if (this.pending) {
            this.pending = false;
            this.token++;
        }
        this._stopScripts();
    }

    /**
     * Let ttw take control.
     * @param {Session} session New session
     */
    _activate (session) {
        const {screen} = this;
        if (this.session) {
            this._detachVariables(this.session);
            this.session.dispose();
            // The pen layer is part of the screen, so it stays
            session.rt.pen_touched();
        } else {
            const pen = this._findPenSkin();
            if (pen) {
                screen.setPenQuality(this.vm.renderer.useHighQualityRender, pen.renderQuality);
                screen.renderer.penWrite(this._readPenSkin(pen));
                session.rt.pen_touched();
            } else {
                screen.renderer.penClear();
            }
        }
        this.prepared = null;
        this.session = session;
        this.errors = 0;
        screen.use(session.skins, session.exact);
        this._resizeCanvas();
        screen.setPenQuality(session.core.info.hq, screen.canvas.width / screen.width);
        session.rt.pen_resize(screen.renderer.penW, screen.renderer.penH);
        this._attachVariables(session);
        session.setPaused(this.paused);

        const {mouse} = this.runtime.ioDevices;
        if (mouse._clientX || mouse._clientY) {
            session.rt.on_mouse(mouse._scratchX, mouse._scratchY, 0, 0);
        }
        this.pull();
        screen.canvas.style.display = 'block';
        this.runtime.frameLoop._restart();
    }

    /**
     * Let scratch-vm take control, continuing from the current state of the project. Running scripts are stopped.
     */
    release () {
        if (this.pending) {
            this.pending = false;
            this.token++;
        }
        const {session, runtime, vm} = this;
        if (!session) return;
        this.updating = true;
        try {
            this.pull();
            const rows = readState(session.core, true);
            const bubbles = rows.map(row => session.core.text(session.rt.bubble_text(row.ptr)));
            session.finishPen();
            this._writePenSkin();
            this._detachVariables(session);
            this.session = null;
            runtime.frameLoop._restart();
            this.dirty = true;
            this.screen.canvas.style.display = 'none';
            session.dispose();
            if (session.question !== null) runtime.emit('QUESTION', null);

            runtime._cloneCounter = 0;
            const layers = [];
            rows.forEach((row, i) => {
                const original = session.targets[row.sprite];
                if (!runtime.targets.includes(original)) return;
                const target = row.original ? original : this._recreateClone(session, original, row);
                if (!target) return;
                EFFECTS.forEach(effect => {
                    target.effects[effect] = row[effect];
                });
                target.updateAllDrawableProperties();
                this._writePenState(target, row);
                if (!target.isStage) {
                    layers.push([row.layer, target]);
                    if (bubbles[i]) runtime.emit('SAY', target, row.think ? 'think' : 'say', bubbles[i]);
                }
            });
            layers.sort((a, b) => a[0] - b[0]);
            for (const [, target] of layers) target.goToFront();
            // Everything has already moved, so there's nothing to interpolate in the current frame
            for (const target of runtime.targets) target.interpolationData = null;
        } finally {
            this.updating = false;
        }
        vm.renderer.dirty = true;
        vm.renderer.draw();
        this._prepareSoon();
    }

    _recreateClone (session, original, row) {
        const clone = original.makeClone();
        if (!clone) return null;
        for (const key of Object.keys(session.synced[row.sprite])) {
            writeTarget(clone, session.targetCostumes[row.sprite], key, normalizeRow(row, key));
        }
        session.core.info.vars.forEach(([id, , target], i) => {
            if (target === row.sprite && clone.variables[id]) {
                clone.variables[id].value = readVar(session.core, i, row.ptr);
            }
        });
        this.runtime.addTarget(clone);
        return clone;
    }

    /**
     * Forget everything about the current project without updating scratch-vm.
     */
    discard () {
        this.token++;
        this.pending = false;
        clearTimeout(this.prepareTimer);
        this._discardPrepared();
        this.blocked = false;
        this.blockMessage = '';
        if (!this.session) return;
        const session = this.session;
        this.session = null;
        this.runtime.frameLoop._restart();
        session.dispose();
        this.screen.canvas.style.display = 'none';
        if (session.question !== null) this.runtime.emit('QUESTION', null);
        this.vm.renderer.dirty = true;
    }

    // ---- Every frame ----

    step () {
        const {session} = this;
        if (!session) {
            this.original._step();
            return;
        }

        const idle = session.rt.thread_count() === 0;
        const edits = this._findEdits();
        if (idle && !this.pending && (this.dirty || edits.length)) {
            // Let scratch-vm handle the project while it's being edited.
            this.release();
            this.original._step();
            return;
        }
        for (const [index, key, value] of edits) {
            session.rt.set_state(session.pointers[index], KIND[key], Number(value));
            session.synced[index][key] = value;
        }

        this.updating = true;
        try {
            this._stepSession(session);
        } finally {
            this.updating = false;
        }
    }

    _stepSession (session) {
        const {runtime} = this;
        runtime.updateCurrentMSecs();
        runtime.threads = runtime.threads.filter(thread => !thread.isKilled);
        runtime.updateThreadMap();
        runtime.emit('BEFORE_EXECUTE');
        if (runtime.interpolationEnabled) session.beginFrame();

        let running = 0;
        if (!this.paused) {
            running = session.rt.thread_count();
            try {
                if (!session.step(runtime.turboMode)) {
                    this._block(new Error('stuck in a loop'));
                    this.release();
                    // scratch-vm is able to interrupt infinite loops
                    this.original.greenFlag();
                    return;
                }
                this.errors = 0;
            } catch (e) {
                log.error('ttw: error in project', e);
                if (++this.errors >= MAX_ERRORS) {
                    this._block(e);
                    this.release();
                    return;
                }
            }
            // Count finished scripts too so that the green flag always lights up
            running = Math.max(running, session.rt.thread_count());
        }

        this.pull();
        runtime._cloneCounter = session.rt.clone_count();
        this._updateMonitorVisibility(session);
        // The only scripts scratch-vm has are monitors
        runtime.redrawRequested = false;
        runtime._pushMonitors();
        runtime.sequencer.stepThreads();
        this._updateTimerMonitors(session);
        runtime.emit('AFTER_EXECUTE');
        runtime._updateGlows();
        runtime._emitProjectRunStatus(running);

        if (runtime._refreshTargets) {
            runtime.emit('TARGETS_UPDATE', false);
            runtime._refreshTargets = false;
        }
        if (runtime._monitorState.dirty) {
            runtime.emit('MONITORS_UPDATE', runtime._monitorState.shallowClone());
            runtime._monitorState.dirty = false;
        }
    }

    _setPaused (paused) {
        this.paused = paused;
        if (this.session) this.session.setPaused(paused);
    }

    /**
     * Find changes made to sprites by something other than us, like the sprite info pane.
     * @returns {Array} List of [target index, property, new value]
     */
    _findEdits () {
        const {targets, targetCostumes, synced} = this.session;
        const result = [];
        targets.forEach((target, i) => {
            const now = readTarget(target, targetCostumes[i]);
            for (const key of Object.keys(now)) {
                if (Object.is(now[key], synced[i][key])) continue;
                // Costume was added after compiling, can't be displayed until restarting
                if (key === 'costume' && now[key] === -1) continue;
                result.push([i, key, now[key]]);
            }
        });
        return result;
    }

    /**
     * Update targets in scratch-vm to match ttw.
     */
    pull () {
        const {session} = this;
        if (!session) return;
        const {targets, targetCostumes, synced} = session;
        const rows = readState(session.core);
        session.pointers = rows.map(i => i.ptr);
        rows.forEach((row, i) => {
            const known = synced[i];
            let changed = false;
            for (const key of Object.keys(known)) {
                const value = normalizeRow(row, key);
                if (Object.is(known[key], value)) continue;
                known[key] = value;
                writeTarget(targets[i], targetCostumes[i], key, value);
                changed = true;
            }
            if (changed) this.runtime.requestTargetsUpdate(targets[i]);
        });
    }

    // ---- Variables ----

    /**
     * Replace the values of the scratch-vm variables with ones that read from ttw. There can be very large lists, so
     * don't copy them unless something actually wants to see them.
     * @param {Session} session The session
     */
    _attachVariables (session) {
        const {rt, core} = session;
        session.variables.forEach((variable, i) => {
            if (!variable) return;
            const isList = core.info.vars[i][3];
            let stamp = null;
            let list = null;
            Object.defineProperty(variable, 'value', {
                configurable: true,
                enumerable: true,
                get: () => {
                    if (!isList) return readVar(core, i);
                    const newStamp = rt.list_stamp(i);
                    if (list === null || newStamp !== stamp) {
                        stamp = newStamp;
                        list = readVar(core, i);
                    }
                    return list;
                },
                set: value => {
                    // The compiler optimizes based on what types it knows each variable can have, so only these
                    // are safe to change while running.
                    const isNumber = value !== '' && Number.isFinite(Number(value));
                    if (!isList && (variable.isCloud || (session.sliders.has(variable.id) && isNumber))) {
                        session.setVar(i, value);
                        return;
                    }
                    this.release();
                    variable.value = value;
                }
            });
        });
    }

    _detachVariables (session) {
        for (const variable of session.variables) {
            if (!variable) continue;
            Object.defineProperty(variable, 'value', {
                configurable: true,
                enumerable: true,
                writable: true,
                value: variable.value
            });
        }
    }

    _updateMonitorVisibility (session) {
        session.variables.forEach((variable, i) => {
            const shown = session.rt.take_shown(i);
            if (shown === 2 || !variable) return;
            this.runtime.monitorBlocks.changeBlock({
                id: variable.id,
                element: 'checkbox',
                value: shown === 1
            });
        });
    }

    _updateTimerMonitors (session) {
        // The timer can be reset by the project, which scratch-vm doesn't know about.
        const {runtime} = this;
        if (!runtime._monitorState.has('timer')) return;
        runtime.requestUpdateMonitor({
            id: 'timer',
            value: Number(session.core.text(session.rt.attr_text(0, 8)))
        });
    }

    // ---- Input ----

    _forwardKey (data) {
        if (!data.key) return;
        const {session} = this;
        const {keyboard} = this.runtime.ioDevices;
        const name = keyboard._keyStringToScratchKey(data.key);
        if (name === '') return;
        if (data.isDown) session.key(name, true);
        // scratch-vm sometimes releases a different key, for example when shift was released first
        for (const key of Array.from(session.keys)) {
            if (!keyboard._keysPressed.includes(key)) session.key(key, false);
        }
    }

    _forwardMouse (data) {
        const {mouse} = this.runtime.ioDevices;
        const isInside = data.x > 0 && data.x < data.canvasWidth && data.y > 0 && data.y < data.canvasHeight;
        this.session.rt.on_mouse(mouse._scratchX, mouse._scratchY, mouse._isDown ? 1 : 0, isInside ? 1 : 0);
    }

    /**
     * Call before letting the user drag a sprite in the editor.
     * @returns {boolean} True if sprites can be dragged using scratch-vm.
     */
    prepareDrag () {
        if (!this.session) return true;
        // Projects handle draggable sprites on their own
        if (this.pending || this.session.rt.thread_count() > 0) return false;
        this.release();
        return true;
    }

    /**
     * @param {number} x Scratch X
     * @param {number} y Scratch Y
     * @returns {string|null} ID of the original version of the sprite at that location
     */
    pickTargetId (x, y) {
        const pointer = this.session.rt.pick_at(x, y) >>> 0;
        const row = readState(this.session.core, true).find(i => i.ptr === pointer);
        return row && row.sprite !== 0 ? this.session.targets[row.sprite].id : null;
    }

    // ---- Rendering ----

    _resizeCanvas () {
        const {renderer} = this.vm;
        const {canvas} = this.screen;
        if (canvas.width !== renderer.canvas.width || canvas.height !== renderer.canvas.height) {
            canvas.width = renderer.canvas.width;
            canvas.height = renderer.canvas.height;
        }
    }

    _drawSession () {
        const {renderer} = this.vm;
        const {canvas} = this.screen;
        this._resizeCanvas();
        if (renderer._snapshotCallbacks.length) this.screen.invalidate();
        if (this.session.draw(this.progress) === false) return;
        if (renderer._snapshotCallbacks.length) {
            const snapshot = canvas.toDataURL();
            const callbacks = renderer._snapshotCallbacks;
            renderer._snapshotCallbacks = [];
            callbacks.forEach(callback => callback(snapshot));
        }
        this._updateMirror(canvas);
    }

    _extractColor (x, y, radius) {
        const {canvas} = this.screen;
        const {width, height} = this.screen;
        const rect = this.vm.renderer.canvas;
        const size = radius * 2;
        const context = document.createElement('canvas').getContext('2d');
        context.canvas.width = context.canvas.height = size;
        context.fillStyle = 'white';
        context.fillRect(0, 0, size, size);
        context.imageSmoothingEnabled = false;
        // The canvas is only guaranteed to have contents right after drawing
        this.screen.invalidate();
        this._drawSession();
        const left = Math.round((x / rect.clientWidth) * width) - radius;
        const top = Math.round((y / rect.clientHeight) * height) - radius;
        const scale = canvas.width / width;
        context.drawImage(canvas, -left, -top, canvas.width / scale, canvas.height / scale);
        const data = new Uint8Array(context.getImageData(0, 0, size, size).data.buffer);
        const center = 4 * ((radius * size) + radius);
        return {
            data,
            width: size,
            height: size,
            color: {r: data[center], g: data[center + 1], b: data[center + 2], a: data[center + 3]}
        };
    }

    /**
     * Like renderer.canvas.captureStream(), but continues to work when switching between renderers.
     * @returns {MediaStream} Stream with a video track
     */
    captureStream () {
        if (!this.mirror) {
            this.mirror = document.createElement('canvas').getContext('2d', {alpha: false});
        }
        const stream = this.mirror.canvas.captureStream();
        if (this.screen) this.screen.invalidate();
        this.vm.renderer.dirty = true;
        this.vm.renderer.draw();
        const [track] = stream.getVideoTracks();
        const stop = track.stop.bind(track);
        track.stop = () => {
            stop();
            this.mirror = null;
        };
        return stream;
    }

    _updateMirror (source) {
        if (!this.mirror) return;
        const {canvas} = this.mirror;
        if (canvas.width !== source.width || canvas.height !== source.height) {
            canvas.width = source.width;
            canvas.height = source.height;
        }
        this.mirror.drawImage(source, 0, 0);
    }

    // ---- Pen ----

    _findPenSkin () {
        return this.vm.renderer._allSkins.find(skin => skin && skin._framebuffer && 'renderQuality' in skin);
    }

    _readPenSkin (skin) {
        const {renderer} = this.vm;
        const [width, height] = skin._size;
        const gl = renderer.gl;
        renderer._doExitDrawRegion();
        const pixels = new Uint8Array(width * height * 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, skin._framebuffer.framebuffer);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return pixels;
    }

    _writePenSkin () {
        const {screen} = this;
        let skin = this._findPenSkin();
        if (!skin) {
            if (!screen.readPen().some(i => i !== 0)) return;
            // The pen extension will create the skin when clearing
            const clear = this.runtime.getOpcodeFunction('pen_clear');
            if (!clear) return;
            clear();
            skin = this._findPenSkin();
        }
        const {renderer} = this.vm;
        const [width, height] = skin._size;
        screen.setPenQuality(renderer.useHighQualityRender, skin.renderQuality);
        // If the stage was just resized, there's nowhere to put this
        if (screen.renderer.penW !== width || screen.renderer.penH !== height) return;
        const pixels = screen.readPen();
        const gl = renderer.gl;
        renderer._doExitDrawRegion();
        gl.bindTexture(gl.TEXTURE_2D, skin._texture);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        skin._silhouetteDirty = true;
    }

    _writePenState (target, row) {
        const state = target.getCustomState('Scratch.pen');
        // Leave sprites that don't use the pen alone
        if (!state && !row.penDown) return;
        target.setCustomState('Scratch.pen', {
            ...state,
            penDown: row.penDown !== 0,
            color: row.penColor,
            saturation: row.penSaturation,
            brightness: row.penBrightness,
            transparency: row.penTransparency,
            _shade: row.penShade,
            penAttributes: {
                color4f: [row.penR, row.penG, row.penB, row.penA],
                diameter: row.penSize
            }
        });
    }
}

/**
 * @param {VM} vm The VM to attach to
 * @returns {Bridge} The bridge. Also available as vm.ttw
 */
const attachBridge = vm => {
    if (!vm.ttw) vm.ttw = new Bridge(vm);
    return vm.ttw;
};

export default attachBridge;
