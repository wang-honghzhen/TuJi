import { compileFigure } from './compileFigure';
import type { FigureInput } from '@/shared/figures';

self.onmessage = async ({data}: MessageEvent<{input: FigureInput; light: boolean}>) => {
  try { self.postMessage({diagram:await compileFigure(data.input,data.light)}); }
  catch (e) { self.postMessage({error:e instanceof Error ? e.message : '图源格式有误'}); }
};
