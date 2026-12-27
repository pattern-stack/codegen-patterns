/**
 * `http/origin.ts`: which web pages may read what the app answers.
 */
import { describe, expect, it } from 'bun:test';

import { allowedOrigins, foreignPage, originsProblem } from '../../../../runtime/http/origin';
import { loadSettings } from '../../../../runtime/settings';

const asked = (headers: Record<string, string>, allowed: readonly string[] = []) => foreignPage(new Headers(headers), allowed)?.code ?? 'passes';

describe('foreignPage', () => {
	it('passes a request that names no page', () => {
		expect(asked({})).toBe('passes');
		expect(asked({ host: 'app.example.com' })).toBe('passes');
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
		expect(foreignPage(new Headers({ origin: 'null' }), [])).toMatchObject({ status: 403, message: expect.stringContaining('HTTP_ORIGINS') });
	});

	it('refuses an Origin given twice, its own twice included', () => {
		for (const origins of [['https://app.example.com', 'https://app.example.com'], ['https://some-site.example', 'https://app.example.com'], ['https://app.example.com', 'null']]) {
			const headers = new Headers({ host: 'app.example.com' });
			for (const origin of origins) headers.append('origin', origin);
			expect(foreignPage(headers, ['https://app.example.com'])?.code).toBe('foreign_page');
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
			if (origin.startsWith('http')) expect(asked({ origin, host, 'sec-fetch-site': site }, allowedOrigins(origin))).toBe('passes');
		}
	});

	it('passes a page the app names, by its whole origin', () => {
		const allowed = allowedOrigins('https://app.example.com, http://localhost:5173');
		expect(asked({ origin: 'https://app.example.com', host: 'api.example.com' }, allowed)).toBe('passes');
		expect(asked({ origin: 'http://localhost:5173', host: 'localhost:3000' }, allowed)).toBe('passes');
		for (const origin of ['http://app.example.com', 'https://app.example.com:444', 'http://localhost:5174']) expect(asked({ origin, host: 'api.example.com' }, allowed)).toBe('foreign_page');
	});
});

describe('HTTP_ORIGINS', () => {
	it('unset names none; what is no origin is refused, by the settings and by what reads them', () => {
		expect(allowedOrigins(undefined)).toEqual([]);
		expect(allowedOrigins('')).toEqual([]);
		expect(allowedOrigins(' https://App.example.com ,')).toEqual(['https://app.example.com']);
		const spec = { sync: { origins: { env: 'HTTP_ORIGINS', secret: false, optional: true, format: 'origins' } } } as const;
		for (const wrong of ['*', 'app.example.com', 'https://app.example.com/', 'https://app.example.com/page', 'https://*.example.com/x', 'null', 'ftp://app.example.com', 'https://me@app.example.com', 'https://ok.example, *']) {
			expect(originsProblem(wrong)).toContain('expected origins like https://app.example.com');
			expect(() => allowedOrigins(wrong)).toThrow('HTTP_ORIGINS');
			expect(() => loadSettings(spec, () => wrong)).toThrow('HTTP_ORIGINS');
		}
		expect(loadSettings(spec, () => undefined).sync.origins).toBeUndefined();
	});
});
