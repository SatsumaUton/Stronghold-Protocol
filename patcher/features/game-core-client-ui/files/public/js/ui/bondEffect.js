// Compose a localized bond's display from the effect the battle actually uses.
// Never mutate the shared data records: two players may show different variants of the same bond.
import { formatBondEffect } from './richText.js';

/**
 * @param {any} bond
 * @param {any} effect
 * @param {number} [layers]
 */
export function bondEffectRecord(bond, effect, layers = 0) {
  if (!bond || !effect || effect.effectType !== 'BOND') return bond;
  // The bond's own effect is already the display record. Overlaying effect.params would replace bb
  // on every season, including when params is an empty object.
  // ⚠ 但阶段表（phaseType / phaseCounts）**只挂在 effect 上**：直接返回 bond 会让
  // bondDisplay → bondStage 拿不到 phaseCounts，规程的「阶段 Ⅰ/Ⅱ/Ⅲ」数字就永远是 0
  // （2026-12-02 修：test/ui 的规程 strip/popup 那 70 多条断言全红就是这个）。
  if (effect.effectId === bond.effectId) {
    return { ...bond, phaseType: effect.phaseType ?? null, phaseCounts: effect.phaseCounts ?? null };
  }
  const record = {
    ...bond,
    effectId: effect.effectId,
    effectDesc: effect.desc,
    effectDescRaw: effect.descRaw,
    effectDescParams: effect.effectDescParams || [],
    bb: effect.params && typeof effect.params === 'object' ? effect.params : bond.bb,
    thresholds: effect.displayThresholds || bond.thresholds,
    // the stage numeral reads the replacement's phase table (bondeffect_yan [3,6,9] makes Ⅲ possible; §37.341)
    phaseType: effect.phaseType ?? null,
    phaseCounts: effect.phaseCounts ?? null,
  };
  // The replacement includes every threshold clause. Do not leave the base bond text under it.
  record.desc = record.descRaw = formatBondEffect(record, layers);
  return record;
}
