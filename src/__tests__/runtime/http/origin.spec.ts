/**
 * `http/origin.ts`: which requests an app answers. Over a real port, in front of everything an app serves: `targets/http.test.ts`.
 */
import { describe, expect, it } from 'bun:test';

import { addressCheck, allowedHosts, allowedOrigins, foreignPage, hostsProblem, listenAddressProblem, originsProblem } from '../../../../runtime/http/origin';
import { loadSettings } from '../../../../runtime/settings';

const asked = (headers: Record<string, string>, allowed: readonly string[] = []) => foreignPage({ method: 'POST', headers: new Headers(headers) }, allowed)?.code ?? 'passes';

describe('foreignPage', () => {
	it('passes a request that names no page', () => {
		expect(asked({})).toBe('passes');
		expect(asked({ host: 'app.example.com' })).toBe('passes');
	});

	it('passes a link from another site, which only reads', () => {
		const linked = (method: string) => foreignPage({ method, headers: new Headers({ host: 'app.example.com', 'sec-fetch-site': 'cross-site' }) }, [])?.code ?? 'passes';
		expect(['GET', 'HEAD', 'POST', 'OPTIONS'].map(linked)).toEqual(['passes', 'passes', 'foreign_page', 'foreign_page']);
	});

	it("passes the app's own page, whatever the port that goes without saying", () => {
		for (const [origin, host] of [
			['https://app.example.com', 'app.example.com'],
			['https://app.example.com', 'app.example.com:443'],
			['https://app.example.com:443', 'app.example.com'],
			['http://app.example.com', 'app.example.com:80'],
			['https://app.example.com', 'APP.example.com'],
			['HTTPS://APP.example.com', 'app.example.com'],
			['http://localhost:3000', 'localhost:3000'],
			['http://[::1]:3000', '[::1]:3000'],
			['http://[::1]', '[::1]:80'],
			['http://[0:0:0:0:0:0:0:1]:3000', '[::1]:3000'],
			// The app is behind something that speaks https for it.
			['https://app.example.com:8443', 'app.example.com:8443'],
		]) {
			expect([origin, asked({ origin: origin!, host: host! })]).toEqual([origin, 'passes']);
		}
	});

	it("refuses another site's, another port's, and a page of no site", () => {
		for (const origin of [
			'https://some-site.example', 'https://app.example.com.some-site.example', 'https://some-siteapp.example.com', 'http://app.example.com:8080', 'null', '', 'file://', 'app.example.com', 'https://some-site.example, https://app.example.com',
		]) {
			expect([origin, asked({ origin, host: 'app.example.com' })]).toEqual([origin, 'foreign_page']);
		}
		expect(foreignPage({ method: 'GET', headers: new Headers({ origin: 'https://some-site.example' }) }, [])).toMatchObject({ status: 403, message: expect.stringContaining('name its origin in HTTP_ORIGINS') });
		// The setting doesn't take these, so the refusal doesn't send anybody there.
		for (const origin of ['null', 'file://']) {
			expect(foreignPage({ method: 'GET', headers: new Headers({ origin }) }, [])!.message).toContain("HTTP_ORIGINS can't name it");
			expect(originsProblem(origin)).not.toBeNull();
		}
	});

	it('refuses an Origin given twice, its own twice included', () => {
		for (const origins of [['https://app.example.com', 'https://app.example.com'], ['https://some-site.example', 'https://app.example.com'], ['https://app.example.com', 'null']]) {
			const headers = new Headers({ host: 'app.example.com' });
			for (const origin of origins) headers.append('origin', origin);
			expect(foreignPage({ method: 'GET', headers }, ['https://app.example.com'])?.code).toBe('foreign_page');
		}
		// Another machine's address is another page, an IPv6 one too.
		expect(asked({ origin: 'http://[::2]:3000', host: '[::1]:3000' })).toBe('foreign_page');
	});

	it('refuses when there is nothing to compare with, or no host in it', () => {
		for (const host of [undefined, '', 'app.example.com/', 'x@app.example.com', 'app.example.com, app.example.com']) {
			expect(asked({ origin: 'https://app.example.com', ...(host === undefined ? {} : { host }) })).toBe('foreign_page');
		}
	});

	it("passes what the browser says is the app's own page, behind a proxy that puts a host of its own there; not what it says of another", () => {
		expect(asked({ origin: 'https://app.example.com', host: 'backend:3000', 'sec-fetch-site': 'same-origin' })).toBe('passes');
		for (const site of ['same-site', 'cross-site', 'none', '']) expect(asked({ origin: 'https://app.example.com', host: 'backend:3000', 'sec-fetch-site': site })).toBe('foreign_page');
	});

	it("takes the browser's word that a page is not the app's own, though the host looks like it", () => {
		for (const [origin, host, site] of [
			// Another app on this machine, behind a proxy that drops the port from `Host`.
			['http://localhost', 'localhost', 'same-site'],
			['https://app.example.com', 'app.example.com', 'same-site'],
			// The http page of an app that is served over https.
			['http://app.example.com', 'app.example.com', 'cross-site'],
			['capacitor://localhost', 'localhost', 'cross-site'],
		] as const) {
			expect([origin, asked({ origin, host, 'sec-fetch-site': site })]).toEqual([origin, 'foreign_page']);
			// Named, it passes all the same.
			expect(asked({ origin, host, 'sec-fetch-site': site }, allowedOrigins(origin))).toBe('passes');
		}
	});

	it('passes a page the app names, by its whole origin', () => {
		const allowed = allowedOrigins('https://app.example.com, http://localhost:5173');
		expect(asked({ origin: 'https://app.example.com', host: 'api.example.com' }, allowed)).toBe('passes');
		expect(asked({ origin: 'http://localhost:5173', host: 'localhost:3000' }, allowed)).toBe('passes');
		for (const origin of ['http://app.example.com', 'https://app.example.com:444', 'http://localhost:5174']) expect(asked({ origin, host: 'api.example.com' }, allowed)).toBe('foreign_page');
	});
});

describe('the page in an app shell', () => {
	const SHELLS = ['capacitor://localhost', 'tauri://localhost', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'];

	it('passes when it is named, letter by letter, and no other passes with it', () => {
		for (const named of SHELLS) {
			for (const origin of [...SHELLS, 'null', 'ionic://localhost', 'capacitor://localhost.some-site.example', 'capacitor://localhost:80', 'CAPACITOR://localhost', 'capacitor://LOCALHOST', 'http://localhost', '']) {
				for (const said of [{}, { 'sec-fetch-site': 'cross-site' }]) {
					expect([named, origin, asked({ origin, host: 'api.example.com', ...said }, allowedOrigins(named))]).toEqual([named, origin, origin === named ? 'passes' : 'foreign_page']);
				}
			}
		}
		expect(allowedOrigins(`${SHELLS.join(',')}, https://App.example.com`)).toEqual([...SHELLS, 'https://app.example.com']);
	});

	it("is not the app's own page because its host is spelled like the app's", () => {
		expect(asked({ origin: 'tauri://localhost', host: 'localhost' })).toBe('foreign_page');
		expect(asked({ origin: 'http://localhost', host: 'localhost' })).toBe('passes');
	});
});

describe('HTTP_ORIGINS', () => {
	it('unset names none; what is no origin is refused, by the settings and by what reads them', () => {
		expect(allowedOrigins(undefined)).toEqual([]);
		expect(allowedOrigins('')).toEqual([]);
		expect(allowedOrigins(' https://App.example.com ,')).toEqual(['https://app.example.com']);
		const spec = { http: { origins: { env: 'HTTP_ORIGINS', secret: false, optional: true, format: 'origins' } } } as const;
		for (const wrong of ['*', 'https://*.example.com', 'chrome-extension://*', 'file://', 'file://localhost', 'wss://app.example.com', 'capacitor://localhost/', 'capacitor://', 'Capacitor://localhost', 'capacitor:localhost', 'constructor', 'app.example.com', 'https://app.example.com/', 'https://app.example.com/page', 'https://*.example.com/x', 'null', 'ftp://app.example.com', 'data://x', 'blob://x', 'https://me@app.example.com', 'https://ok.example, *']) {
			expect(originsProblem(wrong)).toContain('expected origins like https://app.example.com');
			expect(() => allowedOrigins(wrong)).toThrow('HTTP_ORIGINS');
			expect(() => loadSettings(spec, () => wrong)).toThrow('HTTP_ORIGINS');
		}
		expect(loadSettings(spec, () => undefined).http.origins).toBeUndefined();
		// These two are no slip of the pen, so each says why.
		expect(originsProblem('null')).toContain('any site can make such a page');
		expect(originsProblem('https://ok.example, *')).toContain('every page there is');
	});
});

describe('HTTP_HOSTS', () => {
	it('unset names none; what is no name is refused, and a list that names none too, by the settings and by what reads them', () => {
		expect(allowedHosts(undefined)).toEqual([]);
		expect(allowedHosts('')).toEqual([]);
		expect(allowedHosts(' App.example.com ,api.example.com., bücher.example,backend, [::1]')).toEqual(['app.example.com', 'api.example.com', 'xn--bcher-kva.example', 'backend', '[::1]']);
		const spec = { http: { hosts: { env: 'HTTP_HOSTS', secret: false, optional: true, format: 'hosts' } } } as const;
		for (const wrong of ['*', '*.example.com', 'https://app.example.com', 'app.example.com/', 'app.example.com:8443', 'me@app.example.com', 'app example.com', 'ok.example, *', ',', ' ', '.']) {
			expect([wrong, hostsProblem(wrong)]).toEqual([wrong, expect.stringContaining('expected names like app.example.com')]);
			expect(() => allowedHosts(wrong)).toThrow('HTTP_HOSTS');
			expect(() => loadSettings(spec, () => wrong)).toThrow('HTTP_HOSTS');
		}
	});
});

describe('HTTP_LISTEN_ON', () => {
	it('is an address alone', () => {
		for (const right of ['127.0.0.1', '0.0.0.0', '::', '::1', 'fe80::1%en0', '::ffff:127.0.0.1', 'localhost', 'internal-name']) expect([right, listenAddressProblem(right)]).toEqual([right, null]);
		for (const wrong of ['', '*', 'http://0.0.0.0', '0.0.0.0:3000', 'localhost:3000', '[::]', '[::1]:3000', '0.0.0.0/0', '0.0.0.0, ::', ' ']) expect([wrong, listenAddressProblem(wrong)]).toEqual([wrong, expect.stringContaining('expected an address to listen on')]);
		const spec = { http: { listenOn: { env: 'HTTP_LISTEN_ON', secret: false, default: '127.0.0.1', format: 'listen-address' } } } as const;
		expect(loadSettings(spec, () => undefined).http.listenOn).toBe('127.0.0.1');
		expect(() => loadSettings(spec, () => '0.0.0.0:3000')).toThrow('HTTP_LISTEN_ON');
	});

	it('decides whether the name a request was sent to is checked: only where this machine alone is sure to reach the app', () => {
		const refuses = (listenOn: string) => {
			const said: string[] = [];
			const check = addressCheck({ settings: { origins: undefined, hosts: undefined }, listenOn, warn: (message) => said.push(message) });
			const warnings = said.length;
			// Checked, or a warning at the start that it isn't: never neither.
			const checked = check({ method: 'GET', headers: new Headers({ host: 'some-site.example' }) })?.code === 'foreign_host';
			expect(warnings).toBe(checked ? 0 : 1);
			return checked;
		};
		for (const here of ['127.0.0.1', '127.8.9.1', 'localhost', 'LOCALHOST', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '::ffff:7f00:1']) expect([here, refuses(here)]).toEqual([here, true]);
		for (const further of ['0.0.0.0', '::', '10.0.3.7', 'fe80::1%en0', '::ffff:10.0.0.1', '127.example.com', 'localhost.example.com', 'internal-name']) expect([further, refuses(further)]).toEqual([further, false]);
	});
});

it('an address in digits passes as a host, however it is written; a name that looks like one does not', () => {
	const check = addressCheck({ settings: { origins: undefined, hosts: undefined }, listenOn: '127.0.0.1', warn: () => undefined });
	const asked = (host: string) => check({ method: 'POST', headers: new Headers({ host }) })?.code ?? 'passes';
	// `@hono/node-server` answers some of these with a 400 of its own, before the app; `Bun.serve` doesn't.
	for (const host of ['127.0.0.1', '127.0.0.1.', '127.1', '[::1]:3000', '[0:0:0:0:0:0:0:1]', '[::ffff:127.0.0.1]:80', '10.0.3.7:3000', '[fd00::7]']) expect([host, asked(host)]).toEqual([host, 'passes']);
	for (const host of ['127.0.0.1.some-site.example', '1.2.3.4.5', '1.2.3.999', '::1', '[::1', '[some-site.example]', '10-0-3-7.some-site.example']) expect([host, asked(host)]).toEqual([host, 'foreign_host']);
});

it("takes HTTP/2's name where there is no Host, and nothing else for one", () => {
	const check = addressCheck({ settings: { origins: undefined, hosts: undefined }, listenOn: '127.0.0.1', warn: () => undefined });
	const asked = (headers: Record<string, string>, authority?: string | null) => check({ method: 'POST', headers: new Headers(headers), authority })?.code ?? 'passes';
	expect(asked({}, 'localhost:3000')).toBe('passes');
	for (const none of [undefined, null, '', 'some-site.example', 'localhost, some-site.example']) expect([none, asked({}, none)]).toEqual([none, 'foreign_host']);
	// A Host that is there holds, an empty one too.
	for (const host of ['some-site.example', '']) expect([host, asked({ host }, 'localhost')]).toEqual([host, 'foreign_host']);
	expect(asked({ host: 'localhost' }, 'some-site.example')).toBe('passes');
});

describe('what is logged of the refusals', () => {
	const logged = (settings: { hosts?: string }, requests: readonly Record<string, string>[]) => {
		const said: string[] = [];
		const check = addressCheck({ settings: { origins: undefined, hosts: settings.hosts }, listenOn: '127.0.0.1', warn: (message) => said.push(message) });
		const answers = requests.map((headers) => check({ method: 'POST', headers: new Headers(headers) }));
		return { said, answers };
	};
	const own = { host: 'localhost' };

	it('the first of each kind, once, with the setting that lets it pass', () => {
		const kinds: Record<string, string>[] = [
			{ host: 'api:3000' },
			{},
			{ ...own, origin: 'https://app.example.com', 'sec-fetch-site': 'same-site' },
			{ ...own, origin: 'https://app.example.com' },
		];
		const { said, answers } = logged({}, [...kinds, ...kinds, { host: 'other.example' }, { ...own, 'sec-fetch-site': 'cross-site' }]);
		expect(answers.every((refusal) => refusal !== null)).toBe(true);
		expect(said).toHaveLength(4);
		// Each says what the 403 says; the last, whose page may be the app's own, what the check had to go by as well.
		for (const [i, line] of said.entries()) expect(line).toContain(`refused a request (403): ${answers[i]!.message}`);
		expect(said[0]).toContain("'api'");
		expect(said[0]).toContain('HTTP_HOSTS');
		expect(said[1]).toContain('A health check asks by address');
		for (const line of said.slice(2)) expect(line).toContain('HTTP_ORIGINS');
		expect(said.map((line) => line.includes("Its browser didn't say"))).toEqual([false, false, false, true]);
		expect(said[3]).toContain("was sent to 'localhost'");
	});

	it('each kind by itself, whichever came before; and nothing of what passes', () => {
		expect(logged({}, [{}, { host: 'api' }]).said).toHaveLength(2);
		expect(logged({}, [{ ...own, origin: 'null' }, { ...own, 'sec-fetch-site': 'cross-site' }]).said).toHaveLength(2);
		expect(logged({ hosts: 'api' }, [{ host: 'api' }, own, { ...own, origin: 'http://localhost' }]).said).toEqual([]);
	});

	it('a page no setting can name is a kind of its own: it keeps no quiet about one that only has to be named', () => {
		for (const said of [{}, { 'sec-fetch-site': 'cross-site' }]) {
			const lines = logged({}, [{ ...own, origin: 'null', ...said }, { ...own, origin: 'https://app.example.com', ...said }]).said;
			expect(lines).toHaveLength(2);
			expect(lines[1]).toContain('name its origin in HTTP_ORIGINS');
		}
	});

	it('a Host that can\'t be read is a kind of its own too: it keeps no quiet about a name to add', () => {
		const lines = logged({}, [{ host: 'web.1:3000' }, { host: 'api:3000' }]).said;
		expect(lines).toHaveLength(2);
		expect(lines[1]).toContain('HTTP_HOSTS');
	});

	it('writes no control character a request sent', () => {
		// NEL, the one-byte start of a terminal's command, a tab and DEL.
		const sent = '\u0085\u009b\t\u007f';
		for (const headers of [{ host: `a${sent}b` }, { ...own, origin: `https://a${sent}b` }, { ...own, origin: `https://a${sent}b`, 'sec-fetch-site': 'cross-site' }]) {
			// As a server hands them on: \`Headers\` trims only the ends.
			const [line] = logged({}, [headers]).said;
			expect(line).toContain('a????b');
			expect(line).not.toMatch(/\p{Cc}/u);
		}
	});

	it('no more of a request than a name can be long', () => {
		const long = `${'a'.repeat(5000)}.example`;
		for (const headers of [{ host: long }, { ...own, origin: `https://${long}` }, { ...own, origin: `https://${long}`, 'sec-fetch-site': 'cross-site' }]) expect(logged({}, [headers]).said[0]!.length).toBeLessThan(1000);
	});
});

it('says which names belong in HTTP_HOSTS: the ones requests arrive with, whoever puts them there', () => {
	const said: string[] = [];
	const check = (hosts?: string) => addressCheck({ settings: { origins: undefined, hosts }, listenOn: '0.0.0.0', warn: (message) => said.push(message) });
	check();
	expect(said).toHaveLength(1);
	expect(said[0]).toContain('the names requests arrive with: what people type (app.example.com), or what a proxy in front puts in Host (api)');
	// A proxy that puts a name of its own in Host, when only what people type was named: both ways out.
	const refusal = check('app.example.com')({ method: 'GET', headers: new Headers({ host: 'api:3000' }) })!.message;
	for (const way of ["'api'", 'a proxy in front of it puts that name in Host, add it to HTTP_HOSTS', 'have the proxy keep the Host it was sent']) expect(refusal).toContain(way);
	expect(check('app.example.com,api')({ method: 'GET', headers: new Headers({ host: 'api:3000' }) })).toBeNull();
});

describe('what a refusal says of a request', () => {
	it('names what was refused, cut where no name goes on', () => {
		const check = addressCheck({ settings: { origins: undefined, hosts: undefined }, listenOn: '127.0.0.1', warn: () => undefined });
		const said = (headers: Record<string, string>) => check({ method: 'POST', headers: new Headers(headers) })!.message;
		expect(said({ host: `${'a'.repeat(5000)}.example` }).length).toBeLessThan(500);
		expect(said({ host: 'localhost', origin: `https://${'a'.repeat(5000)}.example` }).length).toBeLessThan(500);
		expect(said({})).toContain("doesn't say which name it was sent to. A health check asks by address");
	});

	it("doesn't send anybody to HTTP_HOSTS with a Host no address can hold", () => {
		const check = addressCheck({ settings: { origins: undefined, hosts: undefined }, listenOn: '127.0.0.1', warn: () => undefined });
		for (const host of ['web.1:3000', 'a b', 'x@localhost']) {
			const { message } = check({ method: 'GET', headers: new Headers({ host }) })!;
			expect(message).toContain(`'${host}'`);
			expect(message).not.toContain('HTTP_HOSTS');
			expect(hostsProblem(host.replace(/:3000$/, ''))).not.toBeNull();
		}
	});
});
