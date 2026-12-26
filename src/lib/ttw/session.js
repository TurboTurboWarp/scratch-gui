import {loadSvgString, serializeSvgToString} from '@turbowarp/scratch-svg-renderer';
import {Core} from 'ttw/web/core.js';
import {Renderer} from 'ttw/web/render.js';
import {loadCostume, useSvg} from 'ttw/web/assets.js';
import {rehearse} from 'ttw/web/rehearse.js';
import {warmUp} from 'ttw/web/warmup.js';
import wasmURL from 'ttw/dist/ttw.wasm';

/** If one frame takes longer than this, the project is considered stuck. Only used when the warp timer is enabled. */
const STUCK_TIME = 3000;

let modulePromise = null;
const getModule = () => {
    if (!modulePromise) {
        // Not using compileStreaming() because we can't rely on the server sending the right MIME type
        modulePromise = fetch(wasmURL)
            .then(res => {
                if (!res.ok) throw new Error(`HTTP ${res.status} fetching engine`);
                return res.arrayBuffer();
            })
            .then(buffer => WebAssembly.compile(buffer));
        modulePromise.catch(() => {
            // Allow retrying later
            modulePromise = null;
        });
    }
    return modulePromise;
};

/**
 * Download the compiler and get the browser to optimize it ahead of time.
 * @returns {Promise<void>} Resolves when done. Never rejects.
 */
const warmUpEngine = () => getModule()
    .then(warmUp)
    .catch(() => {});

/**
 * Do something in small steps while the browser is idle.
 * @param {() => boolean} step Returns false when done
 * @returns {() => void} Function to cancel
 */
const whenIdle = step => {
    // Safari doesn't have requestIdleCallback
    const isSupported = typeof requestIdleCallback === 'function';
    let id = null;
    const run = deadline => {
        const end = performance.now() + (isSupported ? deadline.timeRemaining() - 4 : 4);
        do {
            if (!step()) return;
        } while (performance.now() < end);
        schedule();
    };
    const schedule = () => {
        id = isSupported ? requestIdleCallback(run) : setTimeout(run, 16);
    };
    schedule();
    return () => (isSupported ? cancelIdleCallback(id) : clearTimeout(id));
};

/**
 * The parts that are expensive to create and can be reused between sessions: WebGL context, pen layer, costumes.
 */
class Screen {
    constructor (width, height) {
        this.canvas = document.createElement('canvas');
        this.canvas.style.width = '100%';
        this.canvas.style.height = '100%';
        this.canvas.style.display = 'block';
        this.width = width;
        this.height = height;
        this.renderer = new Renderer(this.canvas, width, height);
        /** @type {Map<string, Promise<object>>} */
        this.skins = new Map();
    }

    loadSkin (info, data) {
        const key = `${info.file} ${info.x} ${info.y} ${info.res}`;
        if (!this.skins.has(key)) {
            this.skins.set(key, loadCostume(data, info).catch(() => loadCostume(null, info)));
        }
        return this.skins.get(key);
    }

    /**
     * @param {object[]} skins Skins to display
     * @param {boolean} exact True if the project reads colors from the screen
     */
    use (skins, exact) {
        const gl = this.renderer.gl;
        const keep = new Set(skins);
        for (const [key, promise] of this.skins) {
            promise.then(skin => {
                if (keep.has(skin) || this.skins.get(key) !== promise) return;
                this.skins.delete(key);
                for (const texture of [skin.tex, ...Object.values(skin.mips)]) {
                    if (texture) gl.deleteTexture(texture);
                }
            });
        }
        for (const bubble of this.renderer.bubbles.values()) {
            gl.deleteTexture(bubble.tex);
        }
        this.renderer.bubbles.clear();
        this.renderer.skins = skins;
        this.renderer.exact = exact;
        // ttw from before drawing was skipped when nothing changed doesn't have this
        if (this.renderer.prepare) this.renderer.prepare();
    }

    /** The next draw() will do something even if nothing changed. The canvas can only be read right after drawing. */
    invalidate () {
        if (this.renderer.invalidate) this.renderer.invalidate();
    }

    /**
     * @param {boolean} highQuality True if the project uses high quality pen
     * @param {number} scale Size of the pen layer relative to the stage. Only used by high quality pen.
     */
    setPenQuality (highQuality, scale) {
        const quality = highQuality ? scale : 0;
        if (this.renderer.hq !== quality) this.renderer.setPen(quality);
    }

    readPen () {
        const {penW, penH} = this.renderer;
        const pixels = new Uint8Array(penW * penH * 4);
        this.renderer.penRead(pixels, 0);
        return pixels;
    }

    dispose () {
        const extension = this.renderer.gl.getExtension('WEBGL_lose_context');
        if (extension) extension.loseContext();
    }
}

/**
 * One compiled project.
 */
class Session {
    /**
     * @param {object} options Options
     * @param {object} options.project Parsed project.json
     * @param {Map<string, Uint8Array>} options.costumes Costume files by md5ext
     * @param {Array<AudioBuffer|null>} options.sounds Sounds in the same order as in the project
     * @param {Screen} options.screen Screen to render to
     * @param {AudioEngine} [options.audioEngine] scratch-audio
     * @param {boolean} options.guard True to detect infinite loops
     * @param {(question: string|null) => void} options.onAsk Called when the question to display changes
     * @param {(index: number) => void} options.onCloud Called when a cloud variable was changed by the project
     * @param {() => number} options.now Current time in milliseconds
     */
    static async load (options) {
        const session = new Session(options);
        const module = await getModule();
        const json = new TextEncoder().encode(JSON.stringify(options.project));
        const core = session.core = await Core.load(module, json, session._host());
        const {costumes, colors} = core.info;
        session.skins = await Promise.all(
            costumes.map(info => options.screen.loadSkin(info, options.costumes.get(info.file)))
        );
        session.skins.forEach((s, i) => {
            core.rt.set_skin(i, s.w, s.h, s.cx, s.cy, s.svg ? 1 : 0, s.max);
        });
        session.exact = colors;
        core.rt.ready();
        // Many steps are never displayed when the framerate is higher than the refresh rate, so don't draw those
        core.rt.pen_lazy(1);
        core.rt.seed(...crypto.getRandomValues(new Uint32Array(4)));
        session.json = json;
        return session;
    }

    constructor (options) {
        this.options = options;
        this.screen = options.screen;
        this.playing = new Set();
        this.stepStarted = 0;
        this.pausedAt = null;
        this.pausedTime = 0;
        this.question = null;
        this.keys = new Set();
    }

    get rt () {
        return this.core.rt;
    }

    /**
     * Run the project in a background worker to get the browser to optimize the generated code, and get the shapes of
     * costumes ready for collision detection. Continues to be useful after the green flag is clicked.
     * @param {number} time Maximum time in milliseconds
     */
    rehearse (time) {
        const rehearsal = rehearse(this.core, this.json, this.skins, time);
        const {renderer} = this.screen;
        // Reading an image back from the GPU is slow, so only do that when there's nothing else to do
        const outlines = renderer.outlines && this.rt.looks &&
            renderer.outlines(JSON.parse(this.core.text(this.rt.looks())), this.skins);
        const cancelOutlines = outlines ? whenIdle(() => !outlines.next().done) : () => {};
        this.stopRehearsing = () => {
            // Old versions of ttw can't be stopped
            if (rehearsal.stop) rehearsal.stop();
            cancelOutlines();
        };
    }

    /** Call when this will never be started. */
    stopRehearsing () {
        // Replaced by rehearse()
    }

    _host () {
        const {audioEngine, sounds, onAsk, onCloud, guard, now} = this.options;
        const renderer = this.screen.renderer;
        return {
            guard: guard ? STUCK_TIME : 0,
            js_now: () => (this.pausedAt === null ? now() : this.pausedAt) - this.pausedTime,
            js_elapsed: start => {
                if (start) this.stepStarted = performance.now();
                return performance.now() - this.stepStarted;
            },
            js_load_skin: (id, scale, size) => {
                const pixels = renderer.pixels(this.skins[id], scale);
                if (!pixels) return 0;
                const pointer = this.rt.alloc(pixels.data.length) >>> 0;
                this.core.u8.set(pixels.data, pointer);
                new Uint32Array(this.core.memory.buffer, size >>> 0, 2).set([pixels.width, pixels.height]);
                return pointer;
            },
            js_pen_read: pointer => renderer.penRead(this.core.u8, pointer >>> 0),
            js_pen_lines: (pointer, n) => renderer.penLines(this.core.f32, pointer, n),
            js_pen_clear: () => renderer.penClear(),
            js_pen_stamps: (pointer, n) => renderer.penStamps(this.core.f32, pointer >>> 2, n),
            // 同じ線を重ね続ける作品で、絵が変わらなくなったら描くのをやめる (古い ttw には無い)
            js_pen_again: k => (renderer.penAgain ? renderer.penAgain(k) : 0),
            js_pen_settle: () => renderer.penSettle(),
            js_bubble: (id, think, pointer, length, right, size) => {
                const dimensions = renderer.bubble(id, this.core.text(pointer, length), think, right);
                new Float64Array(this.core.memory.buffer, size >>> 0, 2).set(dimensions);
            },
            js_ask: (pointer, length, show) => {
                const question = show ? this.core.text(pointer, length) : null;
                if (question === null && this.question === null) return;
                this.question = question;
                onAsk(question);
            },
            js_cloud: index => onCloud(index),
            js_loudness: () => (audioEngine ? audioEngine.getLoudness() : -1),
            js_play: (id, target, volume, pitch, pan) => {
                const buffer = sounds[id];
                if (!audioEngine || !buffer) return 0;
                const context = audioEngine.audioContext;
                const source = context.createBufferSource();
                const gain = context.createGain();
                const panner = context.createStereoPanner();
                source.buffer = buffer;
                source.connect(gain);
                gain.connect(panner);
                panner.connect(audioEngine.inputNode);
                const sound = {source, gain, panner, target, id};
                for (const other of this.playing) {
                    if (other.id === id && other.target === target) other.source.stop();
                }
                this.playing.add(sound);
                source.onended = () => {
                    this.playing.delete(sound);
                    panner.disconnect();
                };
                this._tune(sound, volume, pitch, pan);
                source.start();
                return buffer.duration / source.playbackRate.value;
            },
            js_sound: (command, target, volume, pitch, pan) => {
                for (const sound of this.playing) {
                    if (!command) {
                        sound.source.stop();
                    } else if (sound.target === target) {
                        this._tune(sound, volume, pitch, pan);
                    }
                }
            }
        };
    }

    _tune (sound, volume, pitch, pan) {
        sound.gain.gain.value = volume / 100;
        sound.source.playbackRate.value = Math.pow(2, pitch / 120);
        sound.panner.pan.value = Math.max(-1, Math.min(1, pan / 100));
    }

    greenFlag (username) {
        this.rt.set_username(...this.core.send(username));
        this.rt.green_flag();
    }

    stopAll () {
        this.rt.stop_all();
    }

    /**
     * @param {boolean} turbo Turbo mode
     * @returns {boolean} False if the project is stuck in an infinite loop. The session is not usable after that.
     */
    step (turbo) {
        this.rt.set_turbo(turbo ? 1 : 0);
        try {
            this.rt.step();
        } catch (e) {
            if (this.options.guard && performance.now() - this.stepStarted > STUCK_TIME) return false;
            // Something like a stack overflow. Other scripts can continue.
            throw e;
        }
        return true;
    }

    /** Remember what everything looks like for interpolation. Call before step(). */
    beginFrame () {
        this.rt.begin_frame();
    }

    /**
     * @param {number|null} progress null to draw the current state. Otherwise, progress from the state in the last
     * beginFrame() to the current state in [0-1].
     * @returns {boolean} False if nothing was drawn as nothing changed since the last time
     */
    draw (progress) {
        // The size of the pen layer depends on the size of the canvas
        const {canvas, width, renderer} = this.screen;
        this.screen.setPenQuality(this.core.info.hq, canvas.width / width);
        this.rt.pen_resize(renderer.penW, renderer.penH);
        const pointer = progress === null ? this.rt.draw_list() : this.rt.draw_list_at(progress);
        const drawn = renderer.draw(this.core.f32, pointer, this.rt.draw_count());
        if (drawn) renderer.mark();
        return drawn;
    }

    /** Call before reading the pen layer. */
    finishPen () {
        this.rt.pen_show();
    }

    setPaused (paused) {
        if (paused && this.pausedAt === null) {
            this.pausedAt = this.options.now();
        } else if (!paused && this.pausedAt !== null) {
            this.pausedTime += this.options.now() - this.pausedAt;
            this.pausedAt = null;
        }
    }

    key (name, isDown) {
        const id = name.length === 1 ? name.toUpperCase() : name;
        if (isDown) {
            this.keys.add(id);
        } else {
            this.keys.delete(id);
        }
        this.rt.on_key(...this.core.send(name), isDown ? 1 : 0);
    }

    answer (text) {
        this.rt.on_answer(...this.core.send(text));
    }

    setVar (index, value) {
        this.rt.set_var(index, ...this.core.send(String(value)));
    }

    dispose () {
        for (const sound of this.playing) sound.source.stop();
    }
}

useSvg(() => ({loadSvgString, serializeSvgToString}));

export {
    Session,
    Screen,
    STUCK_TIME,
    warmUpEngine
};
