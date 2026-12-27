// Tests of the old recorder must grant the same one-shot opt-in as a user.
async function allowLegacyExport(page) {
  const checkbox = page.locator('#exportAllowLiveCapture');
  await checkbox.evaluate(input => { input.closest('details').open = true; });
  await checkbox.check();
}
module.exports = { allowLegacyExport };
