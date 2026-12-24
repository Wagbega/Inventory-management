import { CrateReturn } from '../types';

export const COMMON_CRATE_BRANDS = [
  'Guinness',
  'Nigerian Breweries (Star/Gulder)',
  'Heineken',
  'Trophy Lager',
  'Budweiser',
  'Coca-Cola / NBC',
  'Goldberg',
  'Life Continental',
  'Origin / Malta',
];

export interface BrandCrateSummary {
  brand: string;
  returned: number;
  takenOut: number;
  netBalance: number;
  physicalCratesOnHand: number;
  unitPrice: number;
  assetValue: number;
  status: 'surplus' | 'outstanding' | 'balanced';
}

export interface CrateAssetValuation {
  brandSummaries: BrandCrateSummary[];
  totalReturned: number;
  totalTakenOut: number;
  overallNetBalance: number;
  totalPhysicalCrates: number;
  totalOutstandingCrates: number;
  totalCratesAssetValue: number;
}

/**
 * Resolves the configured unit price for an empty crate brand (case-insensitive match),
 * falling back to the most recent non-zero unitPrice logged for that brand.
 */
export function getBrandCrateUnitPrice(
  brand: string,
  crateUnitPrices?: Record<string, number>,
  brandLogs?: CrateReturn[]
): number {
  const trimmed = (brand || '').trim();
  const normalized = trimmed.toLowerCase();

  if (crateUnitPrices && normalized) {
    if (typeof crateUnitPrices[trimmed] === 'number' && Number.isFinite(crateUnitPrices[trimmed]) && crateUnitPrices[trimmed] >= 0) {
      return crateUnitPrices[trimmed];
    }
    for (const [key, val] of Object.entries(crateUnitPrices)) {
      if (key.trim().toLowerCase() === normalized && typeof val === 'number' && Number.isFinite(val) && val >= 0) {
        return val;
      }
    }
  }

  if (brandLogs && brandLogs.length > 0) {
    const sorted = [...brandLogs].sort(
      (a, b) =>
        new Date(b.date).getTime() - new Date(a.date).getTime() ||
        (b.createdAt || '').localeCompare(a.createdAt || '')
    );
    for (const log of sorted) {
      if (
        (log.brand || '').trim().toLowerCase() === normalized &&
        typeof log.unitPrice === 'number' &&
        Number.isFinite(log.unitPrice) &&
        log.unitPrice > 0
      ) {
        return log.unitPrice;
      }
    }
  }

  return 0;
}

/**
 * Computes per-brand and total physical empty crate asset valuations.
 * Any brand with a negative net crate balance (more crates taken out than returned)
 * counts as 0 physical crates and ₦0 asset value.
 */
export function calculateCrateAssetValuation(
  crateReturns: CrateReturn[],
  crateUnitPrices?: Record<string, number>
): CrateAssetValuation {
  const brandMap = new Map<
    string,
    { displayName: string; returned: number; takenOut: number; logs: CrateReturn[] }
  >();

  // Map normalized brand keys to preferred configured display names
  const configuredDisplayNames = new Map<string, string>();
  if (crateUnitPrices) {
    Object.keys(crateUnitPrices).forEach((key) => {
      const norm = key.trim().toLowerCase();
      if (norm) configuredDisplayNames.set(norm, key.trim());
    });
  }

  crateReturns.forEach((r) => {
    const rawBrand = (r.brand || 'Unspecified').trim();
    const norm = rawBrand.toLowerCase();
    const existing = brandMap.get(norm);
    if (existing) {
      existing.returned += Number(r.quantity) || 0;
      existing.takenOut += Number(r.cratesTakenOut) || 0;
      existing.logs.push(r);
    } else {
      brandMap.set(norm, {
        displayName: configuredDisplayNames.get(norm) || rawBrand,
        returned: Number(r.quantity) || 0,
        takenOut: Number(r.cratesTakenOut) || 0,
        logs: [r],
      });
    }
  });

  let totalReturned = 0;
  let totalTakenOut = 0;
  let totalPhysicalCrates = 0;
  let totalOutstandingCrates = 0;
  let totalCratesAssetValue = 0;

  const brandSummaries: BrandCrateSummary[] = Array.from(brandMap.values())
    .map((entry) => {
      const net = entry.returned - entry.takenOut;
      const physicalCratesOnHand = Math.max(0, net);
      const unitPrice = getBrandCrateUnitPrice(entry.displayName, crateUnitPrices, entry.logs);
      const assetValue = physicalCratesOnHand * unitPrice;

      totalReturned += entry.returned;
      totalTakenOut += entry.takenOut;
      totalPhysicalCrates += physicalCratesOnHand;
      if (net < 0) {
        totalOutstandingCrates += Math.abs(net);
      }
      totalCratesAssetValue += assetValue;

      const status: BrandCrateSummary['status'] =
        net > 0 ? 'surplus' : net < 0 ? 'outstanding' : 'balanced';

      return {
        brand: entry.displayName,
        returned: entry.returned,
        takenOut: entry.takenOut,
        netBalance: net,
        physicalCratesOnHand,
        unitPrice,
        assetValue,
        status,
      };
    })
    .sort(
      (a, b) =>
        b.assetValue - a.assetValue ||
        Math.abs(b.netBalance) - Math.abs(a.netBalance) ||
        b.returned + b.takenOut - (a.returned + a.takenOut)
    );

  return {
    brandSummaries,
    totalReturned,
    totalTakenOut,
    overallNetBalance: totalReturned - totalTakenOut,
    totalPhysicalCrates,
    totalOutstandingCrates,
    totalCratesAssetValue,
  };
}
