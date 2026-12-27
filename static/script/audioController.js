/**
 * Focus Mixer - Audio Controller
 * Web Audio API による環境音の再生・停止・ボリューム制御
 * Copyright (c) 2026 AliceIndex. All rights reserved.
 * Unauthorized copying of this file, via any medium is strictly prohibited.
 */

import { updateWakeLock } from './uiController.js';

export const SOUND_LIST = [
    // Page 1: Nature
    { id: 'rain', label: { ja: '雨音', en: 'Rain' }, icon: '🌧️', file: 'rain.ogg', category: 'nature' },
    { id: 'bonfire', label: { ja: '焚き火', en: 'Bonfire' }, icon: '🔥', file: 'bonfire.ogg', category: 'nature' },
    { id: 'waves', label: { ja: '波打ち際', en: 'Waves' }, icon: '🌊', file: 'waves.ogg', category: 'nature' },
    { id: 'birds', label: { ja: '野鳥', en: 'Birds' }, icon: '🐦', file: 'birds-opt.ogg', category: 'nature' },
    // Page 2: Ambient & Tech
    { id: 'server', label: { ja: 'サーバー室', en: 'Server Room' }, icon: '🖥️', file: 'server.ogg', category: 'tech' },
    { id: 'cafe', label: { ja: 'カフェ', en: 'Cafe' }, icon: '☕', file: 'cafe-opt.ogg', category: 'tech' },
    { id: 'train', label: { ja: '電車内', en: 'Train' }, icon: '🚃', file: 'train.ogg', category: 'tech' },
    { id: 'fan', label: { ja: '換気扇', en: 'Fan' }, icon: '🌀', file: 'fan.ogg', category: 'tech' },
    // Page 3: Focus
    { id: 'white', label: { ja: 'White', en: 'White Noise' }, icon: '⚪', file: 'white-opt.ogg', category: 'focus' },
    { id: 'pink', label: { ja: 'Pink', en: 'Pink Noise' }, icon: '🌸', file: 'pink-opt.ogg', category: 'focus' },
    { id: 'brown', label: { ja: 'Brown', en: 'Brown Noise' }, icon: '🟤', file: 'brown-opt.ogg', category: 'focus' },
    { id: 'clock', label: { ja: '時計', en: 'Clock' }, icon: '⏱️', file: 'clock.ogg', category: 'focus' }
];

const AudioContextClass = window.AudioContext || window.webkitAudioContext;

let audioCtx = null;
let streamDest = null;
let initPromise = null;
const audioBuffers = {};
const audioSources = {};
const gainNodes = {};
const soundLoadPromises = {};

let mediaSessionPlayHandler = null;
let mediaSessionPauseHandler = null;

function createAudibleSilentWav() {
    const sampleRate = 22050;
    const duration = 30;
    const numSamples = sampleRate * duration;
    const buffer = new ArrayBuffer(44 + numSamples * 2);
    const view = new DataView(buffer);
    const writeString = (offset, str) => {
        for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };
    writeString(0, 'RIFF');
    view.setUint32(4, 36 + numSamples * 2, true);
    writeString(8, 'WAVE');
    writeString(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeString(36, 'data');
    view.setUint32(40, numSamples * 2, true);
    let offset = 44;
    for (let i = 0; i < numSamples; i++) {
        const sample = Math.floor((Math.random() - 0.5) * 16);
        view.setInt16(offset, sample, true);
        offset += 2;
    }
    return new Blob([buffer], { type: 'audio/wav' });
}

const silentTrackEl = document.getElementById('silent-track');
silentTrackEl.src = URL.createObjectURL(createAudibleSilentWav());

// [Issue 15] Safari バックグラウンド再生用の追加 <audio> 要素を動的生成。
// silent-track は WAV ブロブ src で Chrome のグローバルメディアコントロール検出に使い続け、
// stream-output は MediaStreamDestination の srcObject 受け口として Safari の AudioContext を生存させる。
const streamOutputEl = document.createElement('audio');
streamOutputEl.id = 'stream-output';
streamOutputEl.setAttribute('playsinline', '');
streamOutputEl.setAttribute('webkit-playsinline', '');
streamOutputEl.style.display = 'none';
document.body.appendChild(streamOutputEl);

// [Issue 4] 音源ごとに読み込みを分離する。従来は initAudio() が12音源
// （合計約6.2MB）の fetch + decodeAudioData 完了まで待つため、最初に
// 触ったスライダーの音が全音源の読み込み完了まで鳴らなかった。
// 読み込み中は同じ Promise を共有し、二重 fetch を防ぐ。
// [Issue 20] Ogg Vorbis 対応は Safari 18.4 / iOS・iPadOS 18.4 /
// macOS 15.4 以降。それ以前の Apple 環境では decodeAudioData が拒否する。
// ダウンロード前に対応コーデックを判定し、非対応環境は最初から
// 同名の AAC (.m4a) を取得する。判定が外れた場合の保険として、
// Ogg のデコード失敗時にも AAC へフォールバックする。
// Ogg が鳴る環境は従来どおりで、AAC の priming によるループ継ぎ目の
// 影響を受けない。
let preferredExtension = null;
function detectPreferredExtension() {
    if (preferredExtension) return preferredExtension;
    const probe = document.createElement('audio');
    const canOgg = probe.canPlayType('audio/ogg; codecs="vorbis"');
    preferredExtension = canOgg ? '.ogg' : '.m4a';
    return preferredExtension;
}

async function fetchAndDecode(file) {
    const response = await fetch(`/assets/sounds/${file}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${file}`);
    const arrayBuffer = await response.arrayBuffer();
    return audioCtx.decodeAudioData(arrayBuffer);
}

function loadSound(sound) {
    if (!soundLoadPromises[sound.id]) {
        soundLoadPromises[sound.id] = (async () => {
            try {
                const ext = detectPreferredExtension();
                const primaryFile = sound.file.replace(/\.ogg$/, ext);
                try {
                    audioBuffers[sound.id] = await fetchAndDecode(primaryFile);
                } catch (primaryError) {
                    if (ext === '.m4a') throw primaryError;
                    const aacFile = sound.file.replace(/\.ogg$/, '.m4a');
                    console.warn(`Ogg decode failed, falling back to AAC: ${sound.id}`, primaryError);
                    audioBuffers[sound.id] = await fetchAndDecode(aacFile);
                }

                const gainNode = audioCtx.createGain();
                gainNode.gain.value = 0;
                gainNode.connect(streamDest);
                gainNodes[sound.id] = gainNode;
            } catch (e) {
                console.error(`Sound load failed: ${sound.id}`, e);
                delete soundLoadPromises[sound.id];
            }
        })();
    }
    return soundLoadPromises[sound.id];
}

export function initAudio() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
    audioCtx = new AudioContextClass();

    // [Issue 15] Web Audio 出力を MediaStreamDestination 経由で stream-output 要素にルーティング
    // Safari でバックグラウンド／画面ロック時も AudioContext がサスペンドされないようにする。
    // silent-track は WAV ブロブ src のまま維持し、Chrome の URL バーメディアコントロール検出に使う。
    streamDest = audioCtx.createMediaStreamDestination();
    streamOutputEl.srcObject = streamDest.stream;
    streamOutputEl.play().catch(() => { });

    // ストリームに常時微小ノイズを流し、stream-output を「audible」として維持
    const noiseBuffer = audioCtx.createBuffer(1, audioCtx.sampleRate, audioCtx.sampleRate);
    const noiseData = noiseBuffer.getChannelData(0);
    for (let i = 0; i < noiseData.length; i++) {
        noiseData[i] = (Math.random() - 0.5) * 0.0005;
    }
    const noiseSource = audioCtx.createBufferSource();
    noiseSource.buffer = noiseBuffer;
    noiseSource.loop = true;
    noiseSource.connect(streamDest);
    noiseSource.start(0);

    // 全音源の読み込みはバックグラウンドで開始するが、完了は待たない。
    // 実際に必要になった音源は loadSound() の共有 Promise で待つ。
    SOUND_LIST.forEach((sound) => { loadSound(sound); });

    await audioCtx.resume();
    updateMediaSessionMetadata();
    })();
    return initPromise;
}

export async function handleVolumeInput(e, id) {
    // [Issue 40] ユーザージェスチャのうちにメディア要素を再生し、
    // OSのプレイヤー表示とバックグラウンド再生を成立させる。
    // 以前はタイマー開始時にしか silent-track を再生しておらず、
    // スライダーだけ上げた場合はプレイヤーが表示されなかった。
    playSilentTrack();
    if ('mediaSession' in navigator && !navigator.mediaSession.metadata) updateMediaSessionMetadata();
    await initAudio();
    if (audioCtx.state === 'suspended') audioCtx.resume();

    // この音源の読み込みだけを待つ。読み込み中に別のスライダーを
    // 触っても、従来のように gainNodes 未生成で握り潰されない。
    const sound = SOUND_LIST.find((s) => s.id === id);
    if (sound) await loadSound(sound);

    const volume = e.target.value / 100;
    if (!gainNodes[id]) return;

    gainNodes[id].gain.setTargetAtTime(volume, audioCtx.currentTime, 0.05);

    if (volume > 0 && !audioSources[id]) {
        const source = audioCtx.createBufferSource();
        source.buffer = audioBuffers[id];
        source.loop = true;
        source.connect(gainNodes[id]);
        source.start(0);
        audioSources[id] = source;
    } else if (volume === 0 && audioSources[id]) {
        audioSources[id].stop();
        audioSources[id] = null;
    }
    syncMediaSessionWithPlayback();
    updateWakeLock();
}

export async function applyVolumeFromPreset(id, volume) {
    await initAudio();
    const sound = SOUND_LIST.find((s) => s.id === id);
    if (sound) await loadSound(sound);
    if (!gainNodes[id]) return;

    // 読み込み待ちの間にユーザーがスライダーを動かした／ミュートした場合は、
    // 古いプリセット値で上書きしない（スライダーの現在値を正とする）。
    const input = document.querySelector(`input[data-sound="${id}"]`);
    if (input && Number(input.value) / 100 !== volume) return;

    gainNodes[id].gain.setTargetAtTime(volume, audioCtx.currentTime, 0.05);

    if (volume > 0 && !audioSources[id]) {
        const source = audioCtx.createBufferSource();
        source.buffer = audioBuffers[id];
        source.loop = true;
        source.connect(gainNodes[id]);
        source.start(0);
        audioSources[id] = source;
    } else if (volume === 0 && audioSources[id]) {
        audioSources[id].stop();
        audioSources[id] = null;
    }
    syncMediaSessionWithPlayback();
    updateWakeLock();
}

export function muteAll() {
    SOUND_LIST.forEach(sound => {
        const id = sound.id;

        const input = document.querySelector(`input[data-sound="${id}"]`);
        if (input) {
            input.value = 0;
        }

        if (audioCtx && gainNodes[id]) {
            gainNodes[id].gain.setTargetAtTime(0, audioCtx.currentTime, 0.05);
        }

        if (audioSources[id]) {
            audioSources[id].stop();
            audioSources[id] = null;
        }
    });
    syncMediaSessionWithPlayback();
    updateWakeLock();
}

export function isAudioPlaying() {
    for (const id in audioSources) {
        if (audioSources[id]) return true;
    }
    return false;
}

export function playSilentTrack() {
    silentTrackEl.play().catch(() => { });
    if (streamOutputEl.srcObject) {
        streamOutputEl.play().catch(() => { });
    }
}

export function resumeContext() {
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
}

export function suspendContext() {
    if (audioCtx) audioCtx.suspend();
}

export function ensureAudioStarted() {
    playSilentTrack();
    if (!audioCtx) {
        initAudio();
    } else {
        resumeContext();
    }
}

export function setMediaSessionHandlers(playFn, pauseFn) {
    mediaSessionPlayHandler = playFn;
    mediaSessionPauseHandler = pauseFn;
}

export function updateMediaSessionMetadata() {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
        title: 'Focus Mixer - Deep Work',
        artist: 'Pomodoro Timer',
        artwork: [
            { src: '/assets/images/web-app-manifest-192x192.png', sizes: '192x192', type: 'image/png' },
            { src: '/assets/images/web-app-manifest-512x512.png', sizes: '512x512', type: 'image/png' }
        ]
    });
    navigator.mediaSession.setActionHandler('play', () => {
        resumeContext();
        playSilentTrack();
        if (mediaSessionPlayHandler) mediaSessionPlayHandler();
    });
    const pauseFromPlayer = () => {
        if (mediaSessionPauseHandler) mediaSessionPauseHandler();
        suspendContext();
        // [Issue 40] 無音トラックとストリーム出力も止めないと、
        // OSプレイヤーが再生中のまま残って消せない。
        silentTrackEl.pause();
        streamOutputEl.pause();
        navigator.mediaSession.playbackState = 'paused';
    };
    navigator.mediaSession.setActionHandler('pause', pauseFromPlayer);
    try {
        navigator.mediaSession.setActionHandler('stop', pauseFromPlayer);
    } catch (e) { /* stop 未対応環境では無視 */ }
}

// [Issue 40] 実際に鳴っている音源がある間は、メディアセッションを
// playing に保ち、silent-track / stream-output の再生も維持する。
function syncMediaSessionWithPlayback() {
    if (isAudioPlaying()) {
        playSilentTrack();
        setMediaSessionPlaybackState('playing');
    } else {
        setMediaSessionPlaybackState('paused');
    }
}

export function setMediaSessionPlaybackState(state) {
    if (!('mediaSession' in navigator)) return;
    if (!navigator.mediaSession.metadata) updateMediaSessionMetadata();
    navigator.mediaSession.playbackState = state;
}
