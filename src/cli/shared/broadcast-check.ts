/**
 * A broadcast gateway from before BCAST-1 stops generation. `broadcast new` writes the gateway into the app, once, so an
 * app that already had one keeps it after an upgrade: its files import only each other and go on compiling, and any socket
 * joins any channel. The new gateway imports a file the old one didn't have, the port that asks who may join: a gateway
 * that doesn't name it asks nobody, whether or not the file is there.
 *
 * Which files those are, and where, is what the templates' own `to:` says: the only place that decides it.
 */

import fs from 'node:fs';
import path from 'node:path';

import { generatedBannerSource } from '../../../templates/_shared/generated-banner.mjs';
import type { Context } from './context.js';
import { templateRoot } from './hygen.js';
import { projectLayout } from './project-layout.js';
import type { RunRejection } from './run-rejections.js';

/** Where `broadcast new` writes this template's file, from the folder it runs in. */
function writtenTo(template: string): string {
	const to = /^to: (\S+)$/m.exec(fs.readFileSync(path.join(templateRoot(), 'broadcast', 'new', template), 'utf8'));
	if (to === null) throw new Error(`[codegen] templates/broadcast/new/${template} has no 'to:'`);
	return to[1]!;
}

export function broadcastGatewayRejections(ctx: Context): RunRejection[] {
	const [gateway, access] = [writtenTo('websocket-backend.ejs.t'), writtenTo('access.ejs.t')];
	const { root, backendSrc, appModule } = projectLayout(ctx.cwd, ctx.config);
	// It writes under the folder it runs in: the project's, or in a monorepo the backend package's.
	const ranIn = [...new Set([root, path.dirname(backendSrc)])].filter((dir) => !path.relative(root, dir).startsWith('..'));
	return ranIn.flatMap((dir) => {
		const file = path.join(dir, gateway);
		if (!fs.existsSync(file)) return [];
		const source = fs.readFileSync(file, 'utf8');
		if (source.includes(path.basename(access, '.ts')) && fs.existsSync(path.join(dir, access))) return [];
		const shown = (to: string) => path.relative(root, to) || '.';
		const templates = path.relative(dir, templateRoot());
		// The banner of a generated file names the YAML it came from; one from before there were banners doesn't.
		const yaml = generatedBannerSource(source.split('\n', 1)[0] ?? '');
		const command = `HYGEN_TMPLS=${templates.startsWith('..') ? templateRoot() : templates} bunx --bun hygen broadcast new${yaml ? ` --yaml ${yaml}` : ''}`;
		return [
			{
				file,
				message:
					`anybody can join any channel with this broadcast gateway as it was generated (${shown(file)}), and gets everything sent there, another tenant's too. ` +
					'It is from before a socket was asked who it is. What to do:',
				details: [
					'if you wrote or changed this file yourself, move your version to another file name first: the next step writes over it',
					`run '${command}'${dir === root ? '' : ` in ${shown(dir)}`}: it writes over the old files` +
						(yaml ? '' : ". If you gave it a '--yaml' the first time, give it the same one"),
					`say who may join: in ${shown(appModule)}, provide '{ provide: BROADCAST_ACCESS, useClass: YourChannels }', a class whose ` +
						`'mayJoin(requester, channel)' answers true for a channel that caller may join. There is an example in ${shown(path.join(dir, access))}. ` +
						'The app does not start until this and AUTH_USER_CONTEXT are bound',
					`or, if the app doesn't use it any more, delete ${shown(path.dirname(file))}`,
				],
			},
		];
	});
}
