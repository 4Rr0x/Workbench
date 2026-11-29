import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractBufferText } from '../../../src/features/terminals/terminal-buffer.ts';

test('extractBufferText preserves wrapped lines as continuous logical lines', () => {
  const lines = [
    { text: 'https://github.com/example/workbench/blob/main/', isWrapped: false },
    { text: 'packages/desktop/main.mjs#L123-L456', isWrapped: true },
    { text: 'Second logical line', isWrapped: false },
  ];

  const mockBuffer = {
    length: lines.length,
    getLine: (i) => lines[i] ? {
      isWrapped: lines[i].isWrapped,
      translateToString: () => lines[i].text,
    } : undefined,
  };

  const extracted = extractBufferText(mockBuffer);
  const expected = 'https://github.com/example/workbench/blob/main/packages/desktop/main.mjs#L123-L456\nSecond logical line';
  assert.equal(extracted, expected);
});

test('extractBufferText handles multi-byte Unicode and emojis correctly', () => {
  const lines = [
    { text: 'Build status: ✅ Success · 🚀 Deployed', isWrapped: false },
    { text: 'Unicode test: 日本語, Español, Русский, 한국어, 🌟', isWrapped: false },
  ];

  const mockBuffer = {
    length: lines.length,
    getLine: (i) => lines[i] ? {
      isWrapped: lines[i].isWrapped,
      translateToString: () => lines[i].text,
    } : undefined,
  };

  const extracted = extractBufferText(mockBuffer);
  assert.equal(extracted, 'Build status: ✅ Success · 🚀 Deployed\nUnicode test: 日本語, Español, Русский, 한국어, 🌟');
});

test('extractBufferText trims trailing empty lines but preserves internal empty lines', () => {
  const lines = [
    { text: 'Header', isWrapped: false },
    { text: '', isWrapped: false },
    { text: 'Body text', isWrapped: false },
    { text: '', isWrapped: false },
  ];

  const mockBuffer = {
    length: lines.length,
    getLine: (i) => lines[i] ? {
      isWrapped: lines[i].isWrapped,
      translateToString: () => lines[i].text,
    } : undefined,
  };

  const extracted = extractBufferText(mockBuffer);
  assert.equal(extracted, 'Header\n\nBody text');
});
