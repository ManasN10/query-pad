import { expect, test } from '@playwright/test';
import { editor, newNotebook, openAs, replaceText, servers, textOf } from './pad.ts';

const ROUNDS = Number(process.env.ROUNDS ?? 100);

test(`two windows typing in the same word agree ${ROUNDS} times out of ${ROUNDS}`, async ({ browser }) => {
  test.setTimeout(180_000);
  const book = await newNotebook();
  const [one, two] = servers();
  const ada = await openAs(browser, 'Ada', one + book.link);
  const ben = await openAs(browser, 'Ben', two + book.link);
  let agreed = 0;
  for (let round = 0; round < ROUNDS; round++) {
    await replaceText(ada, 'flights');
    await expect.poll(() => textOf(ben)).toBe('flights');
    for (const page of [ada, ben]) {
      await editor(page).click();
      await page.keyboard.press('Home');
      for (let step = 0; step < 3; step++) await page.keyboard.press('ArrowRight');
    }
    await Promise.all([ada.keyboard.type('AAA'), ben.keyboard.type('bbb')]);
    await expect
      .poll(async () => {
        const [left, right] = await Promise.all([textOf(ada), textOf(ben)]);
        return left === right && left.length === 13 ? 'same' : `${left} / ${right}`;
      })
      .toBe('same');
    const merged = await textOf(ada);
    expect(merged.replace(/[^A]/g, '')).toBe('AAA');
    expect(merged.replace(/[^b]/g, '')).toBe('bbb');
    expect(merged.replace(/[Ab]/g, '')).toBe('flights');
    agreed++;
  }
  expect(agreed).toBe(ROUNDS);
});

test('people see each other by name, with a cursor', async ({ browser }) => {
  const book = await newNotebook();
  const [one, two] = servers();
  const ada = await openAs(browser, 'Ada', one + book.link);
  const ben = await openAs(browser, 'Ben', two + book.link);
  await editor(ada).click();
  await expect(ben.getByRole('list', { name: 'Also here' })).toContainText('Ada');
  await expect(ben.locator('.cm-ySelectionInfo')).toHaveText('Ada');
  await ada.close();
  await expect(ben.getByRole('list', { name: 'Also here' })).not.toContainText('Ada');
});

test('offline edits are kept, survive a closed tab, and merge on reconnect', async ({ browser }) => {
  const book = await newNotebook();
  const [one, two] = servers();
  const ada = await openAs(browser, 'Ada', one + book.link);
  const ben = await openAs(browser, 'Ben', two + book.link);
  await replaceText(ada, 'SELECT 1');
  await expect.poll(() => textOf(ben)).toBe('SELECT 1');

  await ada.context().setOffline(true);
  await expect(ada.getByTestId('save-state')).toContainText('Offline');
  await editor(ada).click();
  await ada.keyboard.press('ControlOrMeta+End');
  await ada.keyboard.type(' AS offline');
  await expect(ada.getByTestId('save-state')).toContainText('Not saved');
  await editor(ben).click();
  await ben.keyboard.press('ControlOrMeta+Home');
  await ben.keyboard.type('-- online\n');

  // Close the tab before anything was sent, then come back in a new one.
  const context = ada.context();
  await ada.close();
  await context.setOffline(false);
  const again = await context.newPage();
  await again.goto(one + book.link);
  const merged = '-- online\nSELECT 1 AS offline';
  await expect.poll(() => textOf(again)).toBe(merged);
  await expect.poll(() => textOf(ben)).toBe(merged);
  await expect(again.getByTestId('save-state')).toHaveText('Saved');
});

test('cells can be added and deleted, and HTML in a text cell stays text', async ({ browser }) => {
  const book = await newNotebook();
  const [one, two] = servers();
  const ada = await openAs(browser, 'Ada', one + book.link);
  const ben = await openAs(browser, 'Ben', two + book.link);
  await ada.getByRole('button', { name: 'Add text cell' }).click();
  await replaceText(ada, '# Notes\n<img src=x onerror="document.title=1">', 1);
  await ada.getByRole('button', { name: 'Show text' }).click();
  await expect(ada.locator('.rendered h1')).toHaveText('Notes');
  await expect(ada.locator('.rendered img')).toHaveCount(0);
  await expect(ben.getByTestId('cell')).toHaveCount(2);
  await ada.getByRole('button', { name: 'Delete cell' }).nth(1).click();
  await expect(ben.getByTestId('cell')).toHaveCount(1);
});
