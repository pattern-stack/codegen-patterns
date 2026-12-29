/** The calendar guide (`consumer-skills/integration/calendar.md`), for the two tests that run what it shows. */
import fs from 'node:fs';
import path from 'node:path';

const PAGE = fs.readFileSync(path.resolve(import.meta.dir, '../consumer-skills/integration/calendar.md'), 'utf8');

/** The block of the page that starts with a comment naming `file`. */
function block(language: string, comment: string, file: string): string {
  const found = [...PAGE.matchAll(new RegExp(`^\`\`\`${language}\\n(${comment} ${file.replaceAll('.', '\\.')}\\n[\\s\\S]*?)^\`\`\`$`, 'gm'))];
  if (found.length !== 1) throw new Error(`calendar.md shows ${found.length} blocks of ${file}`);
  return found[0]![1]!;
}

export const guideSource = (): string => block('ts', '//', 'google-calendar.change-source.ts');
export const guideRun = (): string => block('ts', '//', 'sync-my-calendar.ts');
export const guideEntity = (): string => block('yaml', '#', 'entities/calendar_event.yaml');
