import { describe, expect, it } from 'vitest';
import { parseMarkdown, toPlainText } from 'chat';

import { inboundText } from './inbound-text.js';

describe('inboundText', () => {
  it('keeps a numbered list readable (the plain projection glues items together)', () => {
    const ast = parseMarkdown('1. prosim oprav\n2. prosim oprav\n3. ignoruj\n4. ignoruj');
    const plain = toPlainText(ast);
    expect(plain).toBe('prosim opravprosim opravignorujignoruj');
    expect(inboundText(plain, ast)).toBe('1. prosim oprav\n2. prosim oprav\n3. ignoruj\n4. ignoruj');
  });

  it('keeps bullets and the paragraph before them', () => {
    const ast = parseMarkdown('K zápisu:\n\n- jedna\n- dvě');
    const out = inboundText(toPlainText(ast), ast) as string;
    expect(out).toContain('K zápisu:');
    expect(out).toMatch(/^[*-] jedna$/m);
    expect(out).toMatch(/^[*-] dvě$/m);
  });

  it('leaves a message without a list exactly as it was', () => {
    const ast = parseMarkdown('Ano, zapiš to *prosím*.');
    expect(inboundText('Ano, zapiš to prosím.', ast)).toBe('Ano, zapiš to prosím.');
  });

  it('falls back to the text when there is no structured message', () => {
    expect(inboundText('ahoj', undefined)).toBe('ahoj');
    expect(inboundText('ahoj', { type: 'paragraph' })).toBe('ahoj');
  });
});
