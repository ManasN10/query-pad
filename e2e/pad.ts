import { expect, type Browser, type Page } from '@playwright/test';
import { notebook } from '../tests/support/setup.ts';

export const servers = () => [process.env.SERVER_ONE!, process.env.SERVER_TWO!] as const;

export async function newNotebook() {
  const [one] = servers();
  const book = await notebook(one);
  return { ...book, link: `/d/${book.id}#share=${await book.share('EDITOR')}` };
}

/** Opens a shared notebook the way a guest does: follow the link, give a name. */
export async function openAs(browser: Browser, name: string, url: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(url);
  await page.getByLabel('Your name').fill(name);
  await page.getByRole('button', { name: 'Open notebook' }).click();
  await expect(page.getByTestId('save-state')).toHaveText('Saved');
  await expect(page.getByTestId('cell').first()).toBeVisible();
  return page;
}

export const editor = (page: Page, index = 0) => page.locator('.cm-content').nth(index);

/** The text in an editor, without other people's name tags. */
export function textOf(page: Page, index = 0): Promise<string> {
  return editor(page, index).evaluate((element) => {
    const copy = element.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('.cm-ySelectionCaret').forEach((caret) => caret.remove());
    return [...copy.querySelectorAll('.cm-line')].map((line) => line.textContent).join('\n');
  });
}

export async function replaceText(page: Page, text: string, index = 0) {
  await editor(page, index).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(text);
}
