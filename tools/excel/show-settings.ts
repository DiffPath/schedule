// ========================================================================
// Show settings - Office Script for the "Case Assignment" workbook
// (Excel on the web).
// ========================================================================
//
// Split cases makes the Settings sheet very hidden after each split: it
// holds the caseApi key, so it stays out of the sheet tabs and Excel's
// Unhide list, and people who can only read the workbook can't open it
// (they can't run scripts). Run this to see it again; the next split hides
// it. Hiding isn't protection: a downloaded copy still holds the sheet.

function main(workbook: ExcelScript.Workbook) {
    const ws = workbook.getWorksheet('Settings');
    if (!ws) throw new Error('The workbook has no "Settings" sheet.');
    ws.setVisibility(ExcelScript.SheetVisibility.visible);
    ws.activate();
}
