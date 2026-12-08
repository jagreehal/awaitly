import { describe, it, expect } from 'vitest';
import { Linter } from 'eslint';
import plugin from '../src/index.js';

const linter = new Linter({ configType: 'flat' });

const verify = (code: string) =>
  linter.verify(code, [
    {
      languageOptions: { parserOptions: { ecmaVersion: 2022, sourceType: 'module' } },
      plugins: { awaitly: plugin },
      rules: { 'awaitly/result-no-rethrow': 'error' },
    },
  ]);

describe('result-no-rethrow', () => {
  describe('reports a Result turned back into a throw', () => {
    it('throw saved.cause when !saved.ok', () => {
      expect(verify(`async function f() { const saved = await save(x); if (!saved.ok) throw saved.cause; return saved.value; }`)).toHaveLength(1);
    });

    it('throw saved.error in a block', () => {
      expect(verify(`async function f() { const saved = await save(x); if (!saved.ok) { log(saved); throw saved.error; } }`)).toHaveLength(1);
    });

    it('in the else of if (saved.ok)', () => {
      expect(verify(`async function f() { const saved = await save(x); if (saved.ok) { use(saved.value); } else { throw saved.cause; } }`)).toHaveLength(1);
    });

    it('when the test is saved.ok === false', () => {
      expect(verify(`async function f() { const saved = await save(x); if (saved.ok === false) throw saved.cause; }`)).toHaveLength(1);
    });

    it('says what to do instead', () => {
      const [message] = verify(`async function f() { if (!saved.ok) throw saved.cause; }`);
      expect(message.ruleId).toBe('awaitly/result-no-rethrow');
      expect(message.message).toContain('return');
    });
  });

  describe('leaves alone', () => {
    it('does not confuse a shadowed catch binding with the checked Result', () => {
      expect(verify(`function f(saved) {
        if (!saved.ok) {
          try { recover(); } catch (saved) { throw saved.cause; }
        }
      }`)).toHaveLength(0);
    });

    it('returning the failure', () => {
      expect(verify(`async function f() { const saved = await save(x); if (!saved.ok) return saved; return ok(saved.value); }`)).toHaveLength(0);
    });

    it('a throw of something else under the check', () => {
      expect(verify(`function f() { if (!saved.ok) throw new Error('saves cannot fail here'); }`)).toHaveLength(0);
    });

    it('throwing the cause of another value', () => {
      expect(verify(`function f() { if (!saved.ok) throw other.cause; }`)).toHaveLength(0);
    });

    it('throwing .cause with no ok check around it', () => {
      expect(verify(`function f(failure) { throw failure.cause; }`)).toHaveLength(0);
    });

    it('a throw in a function nested under the check', () => {
      expect(verify(`function f() { if (!saved.ok) { later(() => { throw saved.cause; }); } }`)).toHaveLength(0);
    });
  });
});
