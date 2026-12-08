import { describe, it, expect } from 'vitest';
import { Linter } from 'eslint';
import plugin from '../src/index.js';

const linter = new Linter({ configType: 'flat' });

const config = [
  {
    plugins: {
      awaitly: plugin,
    },
    rules: {
      'awaitly/result-no-floating': 'error',
    },
  },
];

describe('no-floating-result', () => {
  describe('valid cases', () => {
    it('allows assigned step()', () => {
      const code = `const result = step(() => fetchUser());`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    it('allows awaited and assigned step()', () => {
      const code = `const result = await step(() => fetchUser());`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    it('allows returned step()', () => {
      const code = `function test() { return step(() => fetchUser()); }`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    it('allows step() in array', () => {
      const code = `[step(() => fetch1()), step(() => fetch2())];`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    it('allows step.retry with assignment', () => {
      const code = `const result = step.retry(() => fetchUser(), { attempts: 3 });`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    it('allows step.withTimeout with assignment', () => {
      const code = `const result = step.withTimeout(() => fetchUser(), { ms: 5000 });`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    it('allows step.all with assignment', () => {
      const code = `const data = await step.all('fetchAll', { user: () => fetchUser('1'), posts: () => fetchPosts('1') });`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    it('allows step.map with assignment', () => {
      const code = `const users = await step.map('fetchUsers', ['1', '2'], (id) => fetchUser(id));`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    it('allows step.workflow with assignment', () => {
      const code = `const result = await step.workflow('child-call', () => childWorkflow.run(async ({ step }) => step('x', () => ok(1))));`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    it('allows step.withFallback with assignment', () => {
      const code = `const user = await step.withFallback('getUser', () => deps.getUser(id), { fallback: () => deps.getUserFromCache(id) });`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    // An awaited step unwraps its value and exits the workflow on an error, so a check step need not be kept
    it('allows an awaited step() whose value is not needed', () => {
      const code = `await step('checkFields', () => fieldsChecked(body));`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    it('allows an awaited step.try() whose value is not needed', () => {
      const code = `await step.try('notify', () => sendEmail(id), { error: 'NOTIFY_FAILED' });`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    it('allows chained step()', () => {
      const code = `step(() => fetchUser()).value;`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    it('allows arrow function implicit return', () => {
      const code = `const fn = () => step(() => fetchUser());`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });
  });

  describe('invalid cases', () => {
    it('reports floating step()', () => {
      const code = `step(() => fetchUser());`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
      expect(messages[0].ruleId).toBe('awaitly/result-no-floating');
      expect(messages[0].message).toContain('step');
    });

    it('reports a discarded awaited step.allSettled(), whose errors would be lost', () => {
      const code = `await step.allSettled('checks', { age: () => checkAge(1) });`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
    });

    it('reports floating step.retry()', () => {
      const code = `step.retry(() => fetchUser(), { attempts: 3 });`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
      expect(messages[0].message).toContain('step.retry');
    });

    it('reports floating step.withTimeout()', () => {
      const code = `step.withTimeout(() => fetchUser(), { ms: 5000 });`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
      expect(messages[0].message).toContain('step.withTimeout');
    });

    it('reports floating step.all()', () => {
      const code = `step.all('fetchAll', { user: () => fetchUser('1') });`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
      expect(messages[0].message).toContain('step.all');
    });

    it('reports floating step.map()', () => {
      const code = `step.map('fetchUsers', ['1', '2'], (id) => fetchUser(id));`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
      expect(messages[0].message).toContain('step.map');
    });

    it('reports floating step.allSettled(), whose errors would be lost', () => {
      const code = `step.allSettled('checks', { age: () => checkAge(1) });`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
      expect(messages[0].message).toContain('step.allSettled');
    });

    it('reports floating step.workflow()', () => {
      const code = `step.workflow('child-call', () => childWorkflow.run(async ({ step }) => step('x', () => ok(1))));`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
      expect(messages[0].message).toContain('step');
    });

    it('reports floating step.withFallback()', () => {
      const code = `step.withFallback('getUser', () => deps.getUser(id), { fallback: () => deps.getUserFromCache(id) });`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
      expect(messages[0].message).toContain('step');
    });

    it('reports multiple floating steps', () => {
      const code = `
        step(() => fetch1());
        step(() => fetch2());
      `;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(2);
    });
  });
});
