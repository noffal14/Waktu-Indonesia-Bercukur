import {
  calculateServicesPricing as calculateCatalogPricing,
  findServiceItemById,
  isPromoActiveNow,
  type ServicesPricingSummary,
} from '@/lib/services-catalog';
import { mapServiceCategoriesToSheetCategory } from '@/lib/sheets-config';
import type { Promo, SelectedServiceInput } from '@/lib/types';

export { findServiceItemById };

export function calculateServicesPricing(
  selections: SelectedServiceInput[],
  promos: Promo[],
  nowMs: number = Date.now()
): ServicesPricingSummary {
  const activePromos = promos.filter((p) => isPromoActiveNow(p, nowMs));
  return calculateCatalogPricing(selections, activePromos);
}

export function mapServiceCategoriesToSheetCategoryLabel(
  kategoriList: string[]
): string {
  return mapServiceCategoriesToSheetCategory(kategoriList);
}
