import { getDB } from "../config/db.js";

export const CATEGORIES_COLLECTION = "categories";

export const CATEGORY_SEED = [
  { name: "Website Templates", sortOrder: 1 },
  { name: "UI Kits", sortOrder: 2 },
  { name: "Source Code", sortOrder: 3 },
  { name: "Graphics", sortOrder: 4 },
  { name: "Illustrations", sortOrder: 5 },
  { name: "Ebooks", sortOrder: 6 },
  { name: "Presentation Templates", sortOrder: 7 },
];

export function slugifyCategoryName(name) {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Idempotent seeding: upserts by slug, so re-running never creates
// duplicate categories. Returns insertion/update counts only.
export async function seedCategories() {
  const db = getDB();
  const now = new Date();
  const operations = CATEGORY_SEED.map((category) => {
    const slug = slugifyCategoryName(category.name);
    return {
      updateOne: {
        filter: { slug },
        update: {
          $set: {
            name: category.name,
            slug,
            isActive: true,
            sortOrder: category.sortOrder,
            updatedAt: now,
          },
          $setOnInsert: { createdAt: now },
        },
        upsert: true,
      },
    };
  });

  const result = await db
    .collection(CATEGORIES_COLLECTION)
    .bulkWrite(operations);
  return {
    inserted: result.upsertedCount,
    updated: result.modifiedCount,
    matched: result.matchedCount,
  };
}

export async function listActiveCategories() {
  const db = getDB();
  const docs = await db
    .collection(CATEGORIES_COLLECTION)
    .find({ isActive: true })
    .sort({ sortOrder: 1, name: 1 })
    .toArray();
  return docs.map((doc) => ({
    id: String(doc._id),
    name: doc.name,
    slug: doc.slug,
    isActive: doc.isActive,
    sortOrder: doc.sortOrder,
  }));
}

export async function findCategoryBySlug(slug) {
  const db = getDB();
  return db.collection(CATEGORIES_COLLECTION).findOne({ slug });
}

export async function findCategoryById(id) {
  const db = getDB();
  return db.collection(CATEGORIES_COLLECTION).findOne({ _id: id });
}
