/**
 * Local dictation when the page is served over HTTPS by a TLS-ending proxy
 * (a Tailscale Service, LH_HTTPS_HOSTS): the browser's POST arrives as plain
 * http with an https Origin. /api/stt/transcribe applies the same gate as the
 * rest of /api, in Proxy and again in the handler, so the listed name's own
 * page may post a clip and no other origin may.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NextRequest } from "next/server";
import { proxy } from "../proxy.ts";
import { encodeWav } from "../src/core/dictation.ts";
import { resolveSettings } from "../src/core/settings-resolution.ts";
import { transcribeLocalRequest, type LocalSttDeps } from "../src/server/local-stt.ts";

const NAME = "lh.example.ts.net";
const URL_ = `http://${NAME}/api/stt/transcribe?language=en`;
const proxied = { LH_DESKTOP_SERVER: undefined, LH_DESKTOP_API_SECRET: undefined, LH_ALLOWED_HOSTS: NAME, LH_HTTPS_HOSTS: NAME };

function withEnv<T>(values: Record<string, string | undefined>, run: () => T): T {
	const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
	for (const [key, value] of Object.entries(values)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return run();
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

const headers = (origin: string): Record<string, string> => ({ host: NAME, "content-type": "audio/wav", origin, "sec-fetch-site": "same-origin" });
const clip = () => encodeWav([new Int16Array([1, -1, 2, -2])], 16000);

/** The handler against a fake transcription endpoint that records what it was sent. */
async function post(origin: string, env: Record<string, string | undefined>) {
	const sent: { url: string; auth: string | null }[] = [];
	const deps: LocalSttDeps = {
		settings: () => resolveSettings({ version: 1, dictation: { provider: "local", localBaseUrl: "http://127.0.0.1:48797/v1" } }).dictation,
		apiKey: () => "k-for-this-url",
		fetch: (async (url: string, init: RequestInit) => {
			sent.push({ url, auth: new Headers(init.headers).get("authorization") });
			return Response.json({ text: " hello from the proxied page " });
		}) as unknown as typeof fetch,
	};
	const res = await withEnv(env, () => transcribeLocalRequest(new Request(URL_, { method: "POST", headers: headers(origin), body: clip() }), deps));
	return { status: res.status, body: (await res.json()) as { text?: string; message?: string }, sent };
}

describe("POST /api/stt/transcribe behind an HTTPS-fronting proxy", () => {
	it("takes a clip from the listed name's own https page and forwards it with the key", async () => {
		const { status, body, sent } = await post(`https://${NAME}`, proxied);
		assert.equal(status, 200);
		assert.equal(body.text, "hello from the proxied page");
		assert.deepEqual(sent, [{ url: "http://127.0.0.1:48797/v1/audio/transcriptions", auth: "Bearer k-for-this-url" }]);
	});

	it("refuses another site's origin, the plain-http origin of the listed name, and an unset LH_HTTPS_HOSTS", async () => {
		for (const [origin, env] of [
			["https://evil.example", proxied],
			[`http://${NAME}`, proxied],
			[`https://${NAME}`, { ...proxied, LH_HTTPS_HOSTS: undefined }],
		] as const) {
			const { status, body, sent } = await post(origin, env);
			assert.equal(status, 403, `${origin} ${env.LH_HTTPS_HOSTS}`);
			assert.match(body.message ?? "", /Cross-site/);
			assert.deepEqual(sent, [], "nothing reaches the transcription endpoint");
		}
	});

	it("refuses a host name that is not in LH_ALLOWED_HOSTS", async () => {
		const { status, body } = await post(`https://${NAME}`, { ...proxied, LH_ALLOWED_HOSTS: undefined });
		assert.equal(status, 403);
		assert.match(body.message ?? "", /host name is not allowed/);
	});

	it("Proxy lets the same request through and stops the cross-site one, so the route is reached the same way", () => {
		const request = (origin: string) => new NextRequest(URL_, { method: "POST", headers: headers(origin), body: clip() });
		withEnv(proxied, () => {
			assert.equal(proxy(request(`https://${NAME}`)).headers.get("x-middleware-next"), "1");
			assert.equal(proxy(request("https://evil.example")).status, 403);
		});
		withEnv({ ...proxied, LH_HTTPS_HOSTS: undefined }, () => assert.equal(proxy(request(`https://${NAME}`)).status, 403));
	});
});
