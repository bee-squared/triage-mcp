import type { Hono } from "hono";
import { createVercelApp } from "./transports/vercel.js";

// Vercel entry point. Vercel's Hono preset looks for a file named app, index
// or server (at the root, then under src/) that imports "hono", and serves
// its default export as one Vercel Function. Keep this file's name and its
// import of "hono". Local runs use `pnpm dev:http` instead.

const app: Hono = createVercelApp().app;

export default app;
