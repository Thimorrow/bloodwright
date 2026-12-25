import { test, expect } from '@playwright/test';

test.describe('Gästeliste', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(new URL('fixture.html', import.meta.url).href);
  });

  test('trägt einen Gast ein', async ({ page }) => {
    const name: string = 'Zoë 🐝';
    const button = page.getByRole('button', { name: 'Eintragen' });
    await expect(button).toBeDisabled();
    await page.getByLabel('Name').fill(name);
    await expect(button).toBeEnabled();
    await button.click();
    await expect(page.locator('output')).toHaveText('Hallo ' + name);
  });

  test('beginnt mit leerem Formular', async ({ page, context }) => {
    await expect(page).toHaveTitle('Gästeliste');
    await expect(page.getByRole('textbox')).toHaveValue('');
    await expect(page.locator('output')).toHaveText('');
    await expect(page.getByRole('button')).toHaveCount(1);
    expect(context.pages().length).toBe(1);
  });
});
