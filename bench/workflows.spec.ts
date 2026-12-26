import { test, expect } from '@playwright/test';

// Both runners use the native window size in the suite benchmark.
test.use({ viewport: null });

test.beforeEach(async ({ page }) => {
  await page.setContent(`<!doctype html>
    <title>Packing list</title>
    <form>
      <label>New item <input required></label>
      <button disabled>Add item</button>
    </form>
    <label><input type="checkbox" id="hide"> Hide packed</label>
    <ul></ul>
    <output></output>
    <script>
      const form = document.querySelector('form');
      const field = form.querySelector('input');
      const add = form.querySelector('button');
      const hide = document.querySelector('#hide');
      const list = document.querySelector('ul');

      function update() {
        for (const row of list.children)
          row.hidden = hide.checked && row.querySelector('input').checked;
        const packed = list.querySelectorAll(':checked').length;
        document.querySelector('output').textContent = packed + ' of ' + list.children.length + ' packed';
      }

      function appendItem(name) {
        const row = document.createElement('li');
        row.innerHTML = '<label><input type="checkbox"> <span></span></label> <button>Remove</button>';
        row.querySelector('span').textContent = name;
        row.querySelector('button').onclick = () => {
          row.remove();
          update();
        };
        list.append(row);
        update();
      }

      list.onchange = hide.onchange = update;
      field.oninput = () => { add.disabled = !field.value.trim(); };
      form.onsubmit = event => {
        event.preventDefault();
        appendItem(field.value.trim());
        form.reset();
        add.disabled = true;
      };
      appendItem('Passport');
      appendItem('Charger');
    </script>`);
});

test('add an item and reset the form', async ({ page }) => {
  const name: string = 'Zoë’s jacket';
  const field = page.getByLabel('New item');
  const add = page.getByRole('button', { name: 'Add item' });
  await field.fill(name);
  await expect(add).toBeEnabled();
  await add.click();
  await expect(page.getByLabel(name)).toBeVisible();
  await expect(page.locator('output')).toHaveText('0 of 3 packed');
  await expect(field).toHaveValue('');
  await expect(add).toBeDisabled();
});

test('reject blank item names', async ({ page }) => {
  const field = page.getByLabel('New item');
  const add = page.getByRole('button', { name: 'Add item' });
  await expect(add).toBeDisabled();
  await field.fill('Boots');
  await expect(add).toBeEnabled();
  await field.fill('   ');
  await expect(add).toBeDisabled();
  await expect(page.getByRole('listitem')).toHaveCount(2);
});

test('append a trimmed item with Enter', async ({ page }) => {
  const field = page.getByLabel('New item');
  await field.fill('  Boots  ');
  await field.press('Enter');
  await expect(page.getByRole('listitem')).toHaveCount(3);
  expect(await page.locator('li span').allTextContents()).toEqual(['Passport', 'Charger', 'Boots']);
});

test('pack and unpack an item', async ({ page }) => {
  const charger = page.getByRole('checkbox', { name: 'Charger' });
  await charger.check();
  await expect(charger).toBeChecked();
  await expect(page.locator('output')).toHaveText('1 of 2 packed');
  await charger.uncheck();
  await expect(page.locator('output')).toHaveText('0 of 2 packed');
});

test('hide and restore packed items', async ({ page }) => {
  const hide = page.getByLabel('Hide packed');
  await page.getByLabel('Passport').check();
  await hide.check();
  await expect(page.getByRole('listitem')).toHaveCount(1);
  await expect(page.getByLabel('Charger')).toBeVisible();
  await hide.uncheck();
  await expect(page.getByRole('listitem')).toHaveCount(2);
  await expect(page.getByLabel('Passport')).toBeChecked();
});

test('remove a packed item', async ({ page }) => {
  const rows = page.getByRole('listitem');
  const passport = rows.filter({ hasText: 'Passport' });
  await passport.getByRole('checkbox').check();
  await expect(page.locator('output')).toHaveText('1 of 2 packed');
  await passport.getByRole('button', { name: 'Remove' }).click();
  await expect(passport).toHaveCount(0);
  await expect(rows).toHaveCount(1);
  await expect(page.getByLabel('Charger')).toBeVisible();
  await expect(page.locator('output')).toHaveText('0 of 1 packed');
});
