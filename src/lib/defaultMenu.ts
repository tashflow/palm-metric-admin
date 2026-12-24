import { doc, serverTimestamp, writeBatch } from 'firebase/firestore';
import { OperationType, db, handleFirestoreError } from './firebase';
import {
  buildNonDestructiveMenuSeedPlan,
  DEFAULT_CATEGORIES,
} from './catalogRegistry';

export * from './catalogRegistry';

export async function syncDefaultCategories(
  existingKeys: Set<string>,
  existingIds: Set<string> = new Set()
): Promise<number> {
  const missing = DEFAULT_CATEGORIES.filter(
    (cat) => !existingIds.has(cat.id) && !existingKeys.has(cat.key)
  );
  if (missing.length === 0) return 0;

  const batch = writeBatch(db);
  for (const cat of missing) {
    const ref = doc(db, 'categories', cat.id);
    batch.set(ref, {
      key: cat.key,
      nameEn: cat.nameEn,
      nameAr: cat.nameAr,
      sortOrder: cat.sortOrder,
      isActive: true,
      allowMilkOption: cat.allowMilkOption,
      allowTemperature: cat.allowTemperature,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }

  try {
    await batch.commit();
    return missing.length;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'categories');
  }
}

export async function syncPalmMetricMenu(existingIds: Set<string>): Promise<number> {
  const missingItems = buildNonDestructiveMenuSeedPlan(existingIds);
  if (missingItems.length === 0) return 0;

  const batch = writeBatch(db);
  for (const item of missingItems) {
    const ref = doc(db, 'menu', item.id);
    batch.set(ref, {
      name: item.name,
      category: item.category,
      price: item.price,
      description: item.description,
      inStock: true,
      imageUrl: '',
      storagePath: '',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }

  try {
    await batch.commit();
    return missingItems.length;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'menu');
  }
}
