/**
 * Another process that uses the same folder: `<folder> race <name> <keys>` tries to be the first at each key and says at
 * which it was; `<folder> churn <name> <rounds>` fills and empties one folder; `<folder> hang <key>` begins a file, says
 * so, and never ends it; `<folder> early` keeps a file that isn't there to be read, and says what it was told.
 */
import { createReadStream } from 'node:fs';
import { localStore } from '@pattern-stack/storage/local';
import { FileExistsError } from '@pattern-stack/storage';

const [folder = '', work = '', name = '', count = '0'] = process.argv.slice(2);
const store = localStore({ folder });

const works: Record<string, () => Promise<void>> = {
  async race() {
    const won: number[] = [];
    for (let i = 0; i < Number(count); i++) {
      try {
        await store.put(`race/${i}`, Buffer.from(name), { contentType: `text/${name}` });
        won.push(i);
      } catch (error) {
        if (!(error instanceof FileExistsError)) throw error;
      }
    }
    process.stdout.write(JSON.stringify(won));
  },
  async churn() {
    for (let i = 0; i < Number(count); i++) {
      // A new file is linked into its folder, and one that may write over is renamed: either can find the folder gone.
      await store.put(`churn/deep/er/${name}`, Buffer.from(name), { overwrite: i % 2 === 0 });
      await store.delete(`churn/deep/er/${name}`);
    }
    await store.put(`churn/deep/er/${name}`, Buffer.from(name));
    process.stdout.write('done');
  },
  async early() {
    const told = await store.put('a', createReadStream('/no/such/file')).catch((error) => error.code);
    // Whatever else the source has to say, it says before this.
    await new Promise((done) => setTimeout(done, 100));
    process.stdout.write(`${told}`);
  },
  async hang() {
    const body = async function* () {
      yield new Uint8Array(1024 * 1024);
      process.stdout.write('begun');
      await new Promise((done) => setTimeout(done, 60_000));
    };
    await store.put(name, body(), { overwrite: true });
  },
};
await works[work]?.();
