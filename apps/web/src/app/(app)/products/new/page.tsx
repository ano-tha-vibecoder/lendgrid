'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { ProductDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { ProductForm } from '@/components/products/product-form';
import { Alert } from '@/components/ui';

export default function NewProductPage() {
  const router = useRouter();
  const { call, can } = useSession();
  if (!can('product.write')) return <Alert tone="warn" title="You don't have permission to create products." />;
  return (
    <>
      <Link href="/products" className="text-sm font-semibold text-forest-700 hover:underline">
        ← Products
      </Link>
      <h1 className="mt-2 text-2xl font-bold tracking-tight">New product</h1>
      <p className="mt-1 mb-6 text-sm text-muted">Saved as a draft. Simulate it, then activate it to make it available for loans.</p>
      <ProductForm
        submitLabel="Save draft"
        onSubmit={async (terms) => {
          const p = await call<ProductDto>('/products', { method: 'POST', body: terms });
          router.push(`/products/${p.id}`);
        }}
      />
    </>
  );
}
