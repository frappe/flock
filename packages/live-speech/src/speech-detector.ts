import { createHash } from 'node:crypto';
import fs from 'node:fs';
import * as ort from 'onnxruntime-node';

const SILERO_SHA256 =
	'1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3';
import {fileURLToPath} from 'node:url';
const MODEL_PATH = fileURLToPath(new URL('../assets/silero-vad/silero_vad.onnx', import.meta.url));
const FRAME_SAMPLES = 512;
const CONTEXT_SAMPLES = 64;
const START_PROBABILITY = 0.5;
const CONTINUE_PROBABILITY = 0.35;

export interface SpeechDecision {
	speech: boolean;
	probability?: number;
}
export interface SpeechDetector {
	readonly mode: string;
	detect(pcm24k: Buffer): Promise<SpeechDecision>;
	reset(): void;
}

const INV_32768 = 1 / 32768;
const TAPS = 63;
const PAD = TAPS - 1;

function dot63(kernel: Float64Array, buf: Float64Array, offset: number): number {
	let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
	for (let j = 0; j < 60; j += 4) {
		s0 += kernel[j]! * buf[offset + j]!;
		s1 += kernel[j + 1]! * buf[offset + j + 1]!;
		s2 += kernel[j + 2]! * buf[offset + j + 2]!;
		s3 += kernel[j + 3]! * buf[offset + j + 3]!;
	}
	return (s0 + s1) + (s2 + s3) + kernel[60]! * buf[offset + 60]! + kernel[61]! * buf[offset + 61]! + kernel[62]! * buf[offset + 62]!;
}

export class VadResampler {
	private buf = new Float64Array(PAD + 2400);
	private phase = 0;
	private static kernels = [0, 0.5].map((fraction) => {
		const taps = new Float64Array(TAPS);
		let sum = 0;
		for (let index = 0; index < TAPS; index++) {
			const position = index - 31 + fraction;
			const cutoff = 7200 / 24000;
			const sinc =
				position === 0
					? 2 * cutoff
					: Math.sin(2 * Math.PI * cutoff * position) / (Math.PI * position);
			const window =
				0.42 -
				0.5 * Math.cos((2 * Math.PI * index) / 62) +
				0.08 * Math.cos((4 * Math.PI * index) / 62);
			const value = sinc * window;
			taps[index] = value;
			sum += value;
		}
		const rev = new Float64Array(TAPS);
		for (let index = 0; index < TAPS; index++) rev[PAD - index] = taps[index]! / sum;
		return rev;
	});

	processPcm(audio: Buffer, out: Float32Array, outOffset: number): number {
		const len = audio.length >>> 1;
		const needed = PAD + len;
		if (this.buf.length < needed) {
			const grown = new Float64Array(needed);
			grown.set(this.buf.subarray(0, PAD));
			this.buf = grown;
		}
		const buf = this.buf;
		for (let i = 0, byteIdx = 0; i < len; i++, byteIdx += 2) {
			const sample = ((audio[byteIdx]! | (audio[byteIdx + 1]! << 8)) << 16) >> 16;
			buf[PAD + i] = sample * INV_32768;
		}
		const k0 = VadResampler.kernels[0]!;
		const k1 = VadResampler.kernels[1]!;
		let written = outOffset;
		let p = 0;
		let phase = this.phase;
		while (p < len) {
			if (phase === 1) {
				out[written++] = dot63(k1, buf, p);
				p += 2;
				phase = 0;
			} else if (phase === 2) {
				p += 1;
				phase = 0;
			} else {
				out[written++] = dot63(k0, buf, p);
				p += 1;
				if (p < len) {
					out[written++] = dot63(k1, buf, p);
					p += 2;
				} else {
					phase = 1;
				}
			}
		}
		if (p > len) phase = 2;
		this.phase = phase;
		buf.copyWithin(0, len, len + PAD);
		return written;
	}
	reset(): void {
		this.buf.fill(0, 0, PAD);
		this.phase = 0;
	}
}

let sharedSession: Promise<ort.InferenceSession> | undefined;
async function session(): Promise<ort.InferenceSession> {
	sharedSession ??= (async () => {
		const model = await fs.promises.readFile(MODEL_PATH);
		if (createHash('sha256').update(model).digest('hex') !== SILERO_SHA256)
			throw new Error('Silero VAD model checksum mismatch');
		return ort.InferenceSession.create(model, {
			executionProviders: ['cpu'],
			intraOpNumThreads: 1,
			interOpNumThreads: 1,
		});
	})().catch(error => {
		sharedSession = undefined;
		throw error;
	});
	return sharedSession;
}

export type VadTensorView = { type: string; data: unknown };
export type VadSessionRunner = {
	run(feeds: { input: ort.Tensor; state: ort.Tensor; sr: ort.Tensor }): Promise<{ [name: string]: VadTensorView | undefined }>;
};

export class SileroSpeechDetector implements SpeechDetector {
	readonly mode = 'silero';
	private resampler = new VadResampler();
	private state = new Float32Array(256);
	private context = new Float32Array(CONTEXT_SAMPLES);
	private modelInput = new Float32Array(CONTEXT_SAMPLES + FRAME_SAMPLES);
	private inputTensor = new ort.Tensor('float32', this.modelInput, [1, CONTEXT_SAMPLES + FRAME_SAMPLES]);
	private stateTensor = new ort.Tensor('float32', this.state, [2, 1, 128]);
	private srTensor = new ort.Tensor('int64', BigInt64Array.from([16000n]), []);
	private work = new Float32Array(FRAME_SAMPLES + 2048);
	private pendingLen = 0;
	private active = false;
	private generation = 0;
	private processing = Promise.resolve();
	private constructor(private model: VadSessionRunner) {}
	static async create(): Promise<SileroSpeechDetector> {
		return new SileroSpeechDetector(await session());
	}
	static fromSession(model: VadSessionRunner): SileroSpeechDetector {
		return new SileroSpeechDetector(model);
	}

	detect(audio: Buffer): Promise<SpeechDecision> {
		const generation = this.generation;
		const result = this.processing.then(() =>
			generation === this.generation
				? this.process(audio, generation)
				: { speech: false },
		);
		this.processing = result.then(
			() => {},
			() => {},
		);
		return result;
	}
	private async process(
		audio: Buffer,
		generation: number,
	): Promise<SpeechDecision> {
		if (!audio.length || audio.length % 2)
			throw new Error('VAD needs complete PCM16 samples');
		const maxResampled = Math.ceil(((audio.length >>> 1) * 2) / 3) + 2;
		const required = this.pendingLen + maxResampled;
		if (this.work.length < required) {
			const grown = new Float32Array(required);
			grown.set(this.work.subarray(0, this.pendingLen));
			this.work = grown;
		}
		const totalLen = this.resampler.processPcm(audio, this.work, this.pendingLen);
		let speech = false;
		let probability = 0;
		let offset = 0;
		const state = this.state;
		const context = this.context;
		const modelInput = this.modelInput;
		const inputTensor = this.inputTensor;
		const stateTensor = this.stateTensor;
		const srTensor = this.srTensor;
		try {
			for (; offset + FRAME_SAMPLES <= totalLen; offset += FRAME_SAMPLES) {
				modelInput.set(context, 0);
				modelInput.set(this.work.subarray(offset, offset + FRAME_SAMPLES), CONTEXT_SAMPLES);
				const output = await this.model.run({
					input: inputTensor,
					state: stateTensor,
					sr: srTensor,
				});
				if (generation !== this.generation) return { speech: false };
				const outTensor = output.output;
				const nextState = output.stateN;
				const value = outTensor?.data instanceof Float32Array ? Number(outTensor.data[0]) : NaN;
				if (
					!Number.isFinite(value) ||
					value < 0 ||
					value > 1 ||
					nextState?.type !== 'float32' ||
					!(nextState.data instanceof Float32Array) ||
					nextState.data.length !== 256
				)
					throw new Error('Invalid Silero VAD output');
				state.set(nextState.data);
				context.set(this.work.subarray(offset + FRAME_SAMPLES - CONTEXT_SAMPLES, offset + FRAME_SAMPLES));
				this.active =
					value >= (this.active ? CONTINUE_PROBABILITY : START_PROBABILITY);
				speech ||= this.active;
				probability = Math.max(probability, value);
			}
		} catch (error) {
			if (generation !== this.generation) return { speech: false };
			throw error instanceof Error ? error : new Error('Silero VAD inference failed');
		}
		const leftover = totalLen - offset;
		if (leftover > 0 && offset > 0) this.work.copyWithin(0, offset, totalLen);
		this.pendingLen = leftover;
		return { speech, probability };
	}
	reset(): void {
		this.generation++;
		this.state = new Float32Array(256);
		this.context = new Float32Array(CONTEXT_SAMPLES);
		this.modelInput = new Float32Array(CONTEXT_SAMPLES + FRAME_SAMPLES);
		this.inputTensor = new ort.Tensor('float32', this.modelInput, [1, CONTEXT_SAMPLES + FRAME_SAMPLES]);
		this.stateTensor = new ort.Tensor('float32', this.state, [2, 1, 128]);
		this.srTensor = new ort.Tensor('int64', BigInt64Array.from([16000n]), []);
		this.pendingLen = 0;
		this.active = false;
		this.resampler.reset();
	}
}

export async function createSpeechDetector(): Promise<SpeechDetector> {
	return SileroSpeechDetector.create();
}
