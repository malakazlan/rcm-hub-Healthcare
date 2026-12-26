import { pins } from './pins.ts';

/**
 * PostgreSQL, the official image. Named by digest, because a tag can be moved and a digest
 * cannot.
 */
export const image = pins.postgres.image;
