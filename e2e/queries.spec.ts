import { expect, test, type Page } from '@playwright/test';
import { editor, newNotebook, openAs, replaceText, servers } from './pad.ts';

const cell = (page: Page) => page.getByTestId('cell').first();

test('a result is marked outdated when its query changes, and the mark clears when it is restored', async ({
  browser,
}) => {
  const book = await newNotebook();
  const [one, two] = servers();
  const ada = await openAs(browser, 'Ada', one + book.link);
  const ben = await openAs(browser, 'Ben', two + book.link);

  await replaceText(ada, 'SELECT count(*) AS flights FROM flights');
  await ada.keyboard.press('ControlOrMeta+Enter');
  for (const page of [ada, ben]) {
    await expect(page.getByTestId('run-status')).toContainText(/^1 row in \d+ ms, run by Ada$/);
    await expect(page.getByRole('region', { name: 'Query result' })).toContainText('631428');
    await expect(page.getByTestId('stale')).toHaveCount(0);
  }

  // Ben changes the query. Both see the mark, and restoring the text clears it for both.
  await editor(ben).click();
  await ben.keyboard.press('ControlOrMeta+End');
  await ben.keyboard.type('x');
  for (const page of [ada, ben]) await expect(page.getByTestId('stale')).toBeVisible({ timeout: 1000 });
  await ben.keyboard.press('Backspace');
  for (const page of [ada, ben]) await expect(page.getByTestId('stale')).toHaveCount(0, { timeout: 1000 });
  // Spaces around the query don't change what it means.
  await ben.keyboard.type('  \n');
  await expect(cell(ben)).toHaveAttribute('data-state', 'done');
});

test('a failed query shows its error', async ({ browser }) => {
  const book = await newNotebook();
  const ada = await openAs(browser, 'Ada', servers()[0] + book.link);
  await replaceText(ada, 'SELECT * FROM missing_table');
  await ada.getByRole('button', { name: 'Run' }).click();
  await expect(ada.locator('.query-error')).toContainText('missing_table does not exist');
  await expect(cell(ada)).toHaveAttribute('data-state', 'failed');
});

test('an uploaded CSV can be queried together with a bundled table, and long results scroll', async ({
  browser,
}) => {
  const book = await newNotebook();
  const ada = await openAs(browser, 'Ada', servers()[1] + book.link);
  const file = {
    name: 'Home airports.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('code,city\nSEA,Seattle\nBOS,Boston\n'),
  };
  await ada.locator('input[type=file]').setInputFiles(file);
  await expect(ada.getByText('Ready to query as home_airports')).toBeVisible();
  await replaceText(
    ada,
    'SELECT city, flight_number FROM flights JOIN home_airports ON origin = code ORDER BY city',
  );
  await ada.getByRole('button', { name: 'Run' }).click();
  await expect(ada.getByTestId('run-status')).toContainText('First 10,000 rows');
  const table = ada.getByRole('region', { name: 'Query result' });
  await expect(table).toContainText('Boston');
  await table.evaluate((element) => element.scrollTo(0, element.scrollHeight));
  await expect(table.locator('tbody tr').nth(5)).toBeVisible();
  expect(await table.locator('tbody tr').count()).toBeLessThan(60);
});
