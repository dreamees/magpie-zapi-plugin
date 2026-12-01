import assert from "node:assert/strict";
import test from "node:test";
import { browserLogin } from "../lib/login.mjs";

test("browser login page serves registration and only accepts its own loopback origin", async () => {
  const connector = {
    signIn: async inputs => {
      if (!inputs.code) return { twoFactor: true, temporary_token: "synthetic-challenge" };
      return { type: "success", zapiVault: "synthetic-ref" };
    },
  };
  const login = await browserLogin(connector);
  try {
    const page = await fetch(login.url);
    const html = await page.text();
    assert.match(html, /立即注册/);
    assert.match(html, /https:\/\/api\.zicc\.cc\/register\?aff=S6HWZVHQ8SGP/);
    assert.equal((await fetch(login.url + "login.js")).status, 200);
    const wrong = await fetch(login.url + "authenticate", {
      method: "POST", headers: { "content-type": "application/json", origin: "https://wrong.invalid" },
      body: JSON.stringify({ email: "test@example.invalid", password: "synthetic-password" }),
    });
    assert.equal(wrong.status, 403);
    const challenge = await fetch(login.url + "authenticate", {
      method: "POST", headers: { "content-type": "application/json", origin: new URL(login.url).origin },
      body: JSON.stringify({ email: "test@example.invalid", password: "synthetic-password" }),
    });
    assert.equal(challenge.status, 200);
    const success = await fetch(login.url + "authenticate", {
      method: "POST", headers: { "content-type": "application/json", origin: new URL(login.url).origin },
      body: JSON.stringify({ temporary_token: "synthetic-challenge", code: "123456" }),
    });
    assert.equal(success.status, 200);
    assert.equal((await login.callback()).type, "success");
  } finally { login.close(); }
});
