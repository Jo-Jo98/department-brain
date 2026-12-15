// Copyright (c) 2026 Department Brain contributors. MIT License: see LICENSE
import { describe, expect, it } from 'vitest';
import { messageForLog } from '../../../src/tools/runtime.js';
import { AddressResolutionError, NotFoundError, PermissionDeniedError, ValidationError } from '../../../src/shared/errors.js';

const logged = (e: { code: string; message: string }) => messageForLog(e.code, e.message);

describe('messageForLog', () => {
  it('keeps messages that the server writes itself', () => {
    const e = new PermissionDeniedError('sam', 'read', 'brain/hr/x.md');
    expect(logged(e)).toBe(e.message);
    expect(logged(new ValidationError('row 9 is out of range'))).toBe('row 9 is out of range');
  });

  it('drops document text that an error quotes, and the headings offered after it', () => {
    const secret = 'WOMBATCASE';
    for (const e of [
      new ValidationError(`Anchor not found: "he said "${secret}" twice". The anchor must match.`),
      new NotFoundError('section', secret, [`${secret} one`, 'Two']),
      new AddressResolutionError(secret, 'no match', [`${secret} and more`]),
      { code: 'internal_error', message: `YAMLParseError: bad value at line 3:\n\n  ${secret}: x` },
    ]) {
      expect(e.message).toContain(secret);
      expect(logged(e)).not.toContain(secret);
      expect(logged(e).length).toBeGreaterThan(10);
    }
  });
});
