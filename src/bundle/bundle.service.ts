import { BadRequestException, Injectable } from '@nestjs/common';
import dayjs from 'dayjs';
import { Product } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma.service';
import { CreateBundleDto } from './dto/create-bundle.dto';
import { UpdateBundleDto } from './dto/update-bundle.dto';

export interface IBundleRes {
  discount: number;
  id: number;
  products: Product[];
}

@Injectable()
export class BundleService {
  constructor(private prisma: PrismaService) {}

  async create(data: CreateBundleDto) {
    await this.assertProductsFree(data.products);

    return await this.prisma.bundle.create({
      data: {
        name: cleanName(data.name),
        products: {
          connect: data.products.map((id) => ({ id }))
        },
        discount: data.discount
      },
      include: bundleInclude
    });
  }

  async update(id: number, data: UpdateBundleDto) {
    if (data.products) await this.assertProductsFree(data.products, id);

    return await this.prisma.bundle.update({
      where: { id },
      data: {
        // Only touch the fields that were actually sent
        products: data.products && {
          set: data.products.map((id) => ({ id }))
        },
        discount: data.discount,
        name: data.name === undefined ? undefined : cleanName(data.name)
      },
      include: bundleInclude
    });
  }

  /**
   * A class belongs to at most one bundle. Connecting it to another bundle
   * would silently move it out of the old one, so refuse instead.
   */
  private async assertProductsFree(productIds: number[], bundleId?: number) {
    const taken = await this.prisma.product.findMany({
      where: {
        id: { in: productIds },
        bundleId: { not: null, ...(bundleId ? { notIn: [bundleId] } : {}) }
      },
      select: { name: true, date_time: true, bundleId: true }
    });

    if (taken.length > 0)
      throw new BadRequestException(
        'Already in another bundle: ' +
          taken
            .map(
              (p) =>
                `${p.name} ${dayjs(p.date_time).format('MM/DD')} (bundle #${p.bundleId})`
            )
            .join(', ')
      );
  }

  async remove(id: number) {
    // Deleting the bundle would silently drop it from coupons restricted to it,
    // turning them into coupons valid for any class.
    const coupons = await this.prisma.coupon.count({
      where: { allowed_bundles: { some: { id } } }
    });
    if (coupons > 0)
      throw new BadRequestException(
        'Bundle is linked to coupons. Remove it from those coupons first.'
      );

    return await this.prisma.bundle.delete({ where: { id } });
  }

  async getAll() {
    return await this.prisma.bundle.findMany({
      include: bundleInclude,
      orderBy: { created_at: 'desc' }
    });
  }

  async getProductsWithPrice(selectedIds: number[]): Promise<IBundleRes[]> {
    const bundels = await this.getAll();
    const selected = new Set(selectedIds);
    const groups = [];
    const used = new Set<number>();
    for (const b of bundels) {
      const ids = b.products.map((el) => el.id);
      const fullySelected =
        ids.length > 0 && ids.every((el) => selected.has(el));
      if (!fullySelected) continue;

      const hasConflict = ids.some((id) => used.has(id));
      if (hasConflict) continue;

      ids.forEach((id) => used.add(id));

      const discount = b.discount / b.products.length;
      const withSalePrice = {
        ...b,
        products: b.products.map((el) => ({
          ...el,
          sale_price: el.price - discount
        }))
      };

      groups.push(withSalePrice);
    }
    const leftOvers = Array.from(selected).filter((id) => !used.has(id));
    const products = await this.prisma.product.findMany({
      where: { id: { in: leftOvers } }
    });

    if (products.length > 0) {
      groups.push({
        discount: 0,
        id: -1,
        products
      });
    }

    return groups;
  }

  async getProductPriceFromBundle(productIds: number[]) {
    const product = (await this.getProductsWithPrice(productIds))
      .flatMap((bundle) => bundle.products)
      .sort((a, b) => (a.sale_price ?? a.price) - (b.sale_price ?? b.price))[0];
    return product.sale_price ?? product.price;
  }
}

const bundleInclude = {
  products: {
    include: { categories: { select: { id: true, name: true } } },
    orderBy: { date_time: 'asc' }
  }
} as const;

const cleanName = (name?: string | null) => name?.trim() || null;
