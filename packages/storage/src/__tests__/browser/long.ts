/** A silent sound too long for a browser to hold: 1 GB, 21 minutes. Its bytes are made when asked for, so it takes no memory. */
import { createFileStore, type FileStore, rangeWithin } from '@pattern-stack/storage';

const SIZE = 1_000_000_000;
const HEAD = 44;
/** Two channels of 96,000 samples a second, 32 bits each: heavy, so that what a player holds is soon played. */
const SAMPLES = 96_000;
const FRAME = 8;

/** One answer to a player: from which byte, and how it ended. */
export interface Part {
  from: number;
  /** Of the whole file, 0 to 1. */
  at: number;
  lastRead: number;
  closed: number | null;
  whole: boolean;
}

export function longSound(): { store: FileStore; parts: Part[] } {
  const head = Buffer.alloc(HEAD);
  head.write('RIFF', 0);
  head.writeUInt32LE(SIZE - 8, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(2, 22);
  head.writeUInt32LE(SAMPLES, 24);
  head.writeUInt32LE(SAMPLES * FRAME, 28);
  head.writeUInt16LE(FRAME, 32);
  head.writeUInt16LE(32, 34);
  head.write('data', 36);
  head.writeUInt32LE(SIZE - HEAD, 40);

  const parts: Part[] = [];
  const modifiedAt = new Date();
  const factsOf = (key: string) => ({ key, size: SIZE, contentType: 'audio/wav', modifiedAt });
  const store = createFileStore({
    write: async () => {},
    delete: async () => {},
    list: async () => ({ files: [], next: null, passedOver: { count: 0, names: [] } }),
    head: async (key) => factsOf(key),
    async read(key, asked) {
      const range = rangeWithin(key, asked, SIZE);
      const end = range.offset + range.length;
      const part: Part = { from: range.offset, at: range.offset / SIZE, lastRead: Date.now(), closed: null, whole: false };
      parts.push(part);
      let next = range.offset;
      return {
        facts: factsOf(key),
        range,
        source: {
          async read() {
            const piece = new Uint8Array(Math.min(256 * 1024, end - next));
            if (next < HEAD) piece.set(head.subarray(next, next + piece.length));
            next += piece.length;
            part.lastRead = Date.now();
            part.whole = next === end;
            return piece;
          },
          async close() {
            part.closed = Date.now();
          },
        },
      };
    },
  });
  return { store, parts };
}

/** Jumps far ahead and back, then lies paused for `pause` milliseconds, and plays on past all it held. It says each step to `/say`. */
export const longPage = (pause: number) => `<!doctype html><title>a long sound</title>
<script>
const say = (step, more) => fetch('/say', { method: 'POST', body: JSON.stringify({ step, at: player.currentTime, ...more }) });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const until = async (is) => { for (const end = Date.now() + 15000; !is() && Date.now() < end; ) await sleep(50); };
const player = document.createElement('audio');
player.muted = true; player.preload = 'auto'; player.src = '/long.wav';
// To where it plays without asking for more.
const held = () => { for (let i = 0; i < player.buffered.length; i++) if (player.buffered.start(i) <= player.currentTime && player.currentTime <= player.buffered.end(i)) return player.buffered.end(i); return player.currentTime; };
onload = async () => {
  document.body.append(player);
  try {
    await player.play();
    for (const part of [0.8, 0.5]) {
      const there = player.duration * part;
      player.currentTime = there;
      await until(() => player.currentTime > there + 1);
      await say('jumped to ' + part, { there });
    }
    player.pause();
    await say('paused');
    await sleep(${pause});
    const end = held(), from = player.currentTime;
    await say('pressed', { held: end });
    await player.play();
    await until(() => player.currentTime > from + 1);
    await say('plays', { from });
    // Faster, so that the test needn't wait until what it held is played.
    player.playbackRate = 8;
    await until(() => player.currentTime > end + 5);
    await say('done', { held: end });
  } catch (error) { await say('done', { error: String(error) }); }
};
</script>`;
