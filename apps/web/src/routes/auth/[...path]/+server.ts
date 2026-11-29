// Sign-in pages (accounts mode): /auth/google, its callback, sign-out and
// device approval, all handled by the server's API app
// (packages/server/src/auth-routes.ts), which renders its own plain pages.
// An endpoint, so the app's `ssr = false` does not apply and no client code
// is sent.

import type { RequestHandler } from '@sveltejs/kit';
import { serverApp } from '#lib/server/app.ts';

export const prerender = false;

const handler: RequestHandler = ({ request, getClientAddress }) => {
  let clientAddress = 'unknown';
  try {
    clientAddress = getClientAddress();
  } catch {
    // Not every adapter knows the address; requests are then limited together.
  }
  return serverApp().handle(request, { clientAddress });
};

export const GET = handler;
export const POST = handler;
