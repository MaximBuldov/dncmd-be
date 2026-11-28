import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { AuditService } from 'src/audit/audit.service';
import { BundleService } from 'src/bundle/bundle.service';
import { Coupon, DiscountType, Role } from 'src/generated/prisma/client';
import { CouponGetPayload } from 'src/generated/prisma/models';
import { MailService } from 'src/mail/mail.service';
import { PrismaService } from 'src/prisma.service';
import { CreateCouponDto } from './dto/create-coupon.dto';
import { CouponQueryDto } from './dto/query-coupon.dto';
import { UpdateCouponDto } from './dto/update-coupon.dto';
import { ValidateCouponDto } from './dto/validate-coupon.dto';

export interface CodeValidation {
  valid: boolean;
  coupon: Coupon;
  message?: string;
}

@Injectable()
export class CouponService {
  private readonly logger = new Logger(CouponService.name);

  constructor(
    private prisma: PrismaService,
    private mailService: MailService,
    private readonly bundleService: BundleService,
    private audit: AuditService
  ) {}

  async create({ notify_all, ...data }: CreateCouponDto, actorId?: number) {
    const oldCoupon = await this.prisma.coupon.findUnique({
      where: { code: data.code.toLowerCase() }
    });

    if (oldCoupon) throw new BadRequestException('Coupon already exists');

    const coupon = await this.prisma.coupon.create({
      data: {
        ...data,
        code: data.code.toLowerCase(),
        allowed_users: {
          connect: data.allowed_users?.map((id) => ({ id }))
        },
        used_by: { connect: [] },
        allowed_cat: {
          connect: data.allowed_cat?.map((id) => ({ id }))
        },
        allowed_bundles: {
          connect: data.allowed_bundles?.map((id) => ({ id }))
        },
        isPublic: !data.allowed_users?.length
      },
      include: {
        allowed_users: selectUser,
        allowed_cat: true,
        allowed_bundles: selectBundle
      }
    });

    await this.audit.log({
      actorId,
      action: 'coupon.create',
      entity: 'coupon',
      entityId: coupon.id,
      data: {
        code: coupon.code,
        amount: coupon.amount,
        discount_type: coupon.discount_type,
        allowed_users: coupon.allowed_users.map((u) => u.id),
        allowed_cat: coupon.allowed_cat.map((c) => c.id),
        allowed_bundles: coupon.allowed_bundles.map((b) => b.id),
        notify_all: !!notify_all
      }
    });

    if (coupon.isPublic && notify_all) {
      void this.notifyAllStudents(coupon);
    } else {
      coupon.allowed_users.forEach((user) => {
        void this.mailService.coupon(user, coupon.code, coupon.amount);
      });
    }

    return coupon;
  }

  /**
   * Emails a public coupon to every active student. Runs in the background,
   * one email at a time, so a large list does not hold the request or hit
   * Brevo's rate limits.
   */
  private async notifyAllStudents(coupon: Pick<Coupon, 'code' | 'amount'>) {
    const students = await this.prisma.user.findMany({
      where: { role: Role.customer, removed: false },
      select: { email: true, first_name: true }
    });

    let sent = 0;
    for (const student of students) {
      if (await this.mailService.coupon(student, coupon.code, coupon.amount))
        sent++;
    }
    this.logger.log(
      `Coupon "${coupon.code}" emailed to ${sent}/${students.length} students`
    );
  }

  async findMy(id: number) {
    return await this.prisma.coupon.findMany({
      where: {
        used_by: {
          none: { id }
        },
        date_expires: {
          gte: new Date()
        },
        OR: [
          {
            allowed_users: {
              some: { id }
            }
          },
          { isPublic: true }
        ]
      },
      orderBy: {
        created_at: 'desc'
      },
      include: {
        allowed_users: true,
        allowed_cat: true,
        allowed_bundles: selectBundle
      }
    });
  }

  async findOne(id: number, { code, products }: ValidateCouponDto) {
    const coupon = await this.prisma.coupon.findUnique({
      where: {
        code: code.toLowerCase(),
        used_by: { none: { id } },
        OR: [{ date_expires: null }, { date_expires: { gte: new Date() } }],
        AND: [
          {
            OR: [{ isPublic: true }, { allowed_users: { some: { id } } }]
          }
        ]
      },
      include: {
        allowed_cat: true,
        allowed_bundles: selectBundle
      }
    });

    if (!coupon) {
      return {
        valid: false,
        coupon,
        message:
          'Coupon is invalid, expired, or not available for your account.'
      };
    }

    return await this.validateCoupon(coupon, products);
  }

  async useCoupon(
    userId: number,
    coupon: Coupon,
    action: 'connect' | 'disconnect'
  ) {
    await this.prisma.coupon.update({
      where: { code: coupon.code.toLowerCase() },
      data: {
        used_by: {
          [action]: { id: userId }
        }
      }
    });
  }

  async update(
    id: number,
    { notify_all, ...data }: UpdateCouponDto,
    actorId?: number
  ) {
    await this.audit.log({
      actorId,
      action: 'coupon.update',
      entity: 'coupon',
      entityId: id,
      data: JSON.parse(JSON.stringify(data))
    });

    const before = data?.allowed_users
      ? await this.prisma.coupon.findUnique({
          where: { id },
          select: { allowed_users: { select: { id: true } } }
        })
      : null;

    const coupon = await this.prisma.coupon.update({
      where: { id },
      data: {
        ...data,
        // Same rule as on create: no allowed users means anyone can use it
        isPublic: data?.allowed_users ? !data.allowed_users.length : undefined,
        allowed_users: !!data?.allowed_users
          ? {
              set: data.allowed_users.map((id) => ({ id }))
            }
          : undefined,
        used_by: !!data?.used_by
          ? {
              set: data.used_by.map((id) => ({ id }))
            }
          : undefined,
        allowed_cat: !!data?.allowed_cat
          ? {
              set: data.allowed_cat.map((id) => ({ id }))
            }
          : undefined,
        allowed_bundles: !!data?.allowed_bundles
          ? {
              set: data.allowed_bundles.map((id) => ({ id }))
            }
          : undefined
      },
      include: {
        used_by: selectUser,
        allowed_users: selectUser,
        allowed_cat: true,
        allowed_bundles: selectBundle
      }
    });

    if (coupon.isPublic && notify_all) {
      void this.notifyAllStudents(coupon);
    } else if (before) {
      // Notify only users added by this edit, like on create
      const had = new Set(before.allowed_users.map((u) => u.id));
      coupon.allowed_users
        .filter((u) => !had.has(u.id))
        .forEach((user) => {
          void this.mailService.coupon(user, coupon.code, coupon.amount);
        });
    }

    return coupon;
  }

  async remove(id: number, actorId?: number): Promise<Coupon> {
    const coupon = await this.prisma.coupon.findUnique({
      where: { id },
      include: { orders: true }
    });

    if (coupon && coupon.orders.length > 0)
      throw new BadRequestException(
        'Coupon is already linked to an order and cannot be deleted'
      );

    const deleted = await this.prisma.coupon.delete({
      where: { id }
    });

    await this.audit.log({
      actorId,
      action: 'coupon.delete',
      entity: 'coupon',
      entityId: id,
      data: { code: deleted.code, amount: deleted.amount }
    });

    return deleted;
  }

  async findAll({ per_page, page }: CouponQueryDto) {
    const skip = (+page - 1) * +per_page;

    return await this.prisma.$transaction([
      this.prisma.coupon.findMany({
        take: +per_page,
        skip,
        orderBy: { created_at: 'desc' },
        include: {
          allowed_users: selectUser,
          used_by: selectUser,
          orders: true,
          allowed_cat: true,
          allowed_bundles: selectBundle
        }
      }),
      this.prisma.coupon.count()
    ]);
  }

  private async validateCoupon(
    coupon: CouponGetPayload<{
      include: { allowed_cat: true; allowed_bundles: typeof selectBundle };
    }>,
    productIds: number[]
  ): Promise<CodeValidation> {
    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds }, is_canceled: false },
      include: { categories: true }
    });

    if (products.length === 0) {
      return {
        valid: false,
        coupon,
        message: 'No valid products found for the provided IDs.'
      };
    }

    let candidates = products;

    // Bundle-restricted coupon: applies only to products of an allowed bundle
    // that is fully in the cart (i.e. the bundle discount is actually applied).
    const allowedBundleIds = coupon.allowed_bundles.map((b) => b.id);
    if (allowedBundleIds.length > 0) {
      const groups = await this.bundleService.getProductsWithPrice(
        products.map((p) => p.id)
      );
      const bundleProductIds = new Set(
        groups
          .filter((g) => allowedBundleIds.includes(g.id))
          .flatMap((g) => g.products.map((p) => p.id))
      );

      if (bundleProductIds.size === 0) {
        return {
          valid: false,
          coupon,
          message:
            'This coupon applies only when all classes of an eligible bundle are in your cart.'
        };
      }

      candidates = products.filter((p) => bundleProductIds.has(p.id));
    }

    const allowedCatIds = coupon.allowed_cat.map((c) => c.id);
    const hasCategoryRestriction = allowedCatIds.length > 0;

    const eligibleItems = hasCategoryRestriction
      ? candidates.filter((item) =>
          item.categories.some((cat) => allowedCatIds.includes(cat.id))
        )
      : candidates;

    if (eligibleItems.length === 0) {
      return {
        valid: false,
        coupon,
        message: 'None of your selected products are eligible for this coupon.'
      };
    }

    if (coupon.discount_type === DiscountType.credit) {
      const price = await this.bundleService.getProductPriceFromBundle(
        eligibleItems.map((el) => el.id)
      );
      coupon.amount = price;
    }

    return {
      valid: true,
      coupon
    };
  }
}

const selectBundle = {
  include: {
    products: {
      select: {
        id: true,
        name: true,
        date_time: true,
        categories: { select: { id: true, name: true } }
      },
      orderBy: { date_time: 'asc' }
    }
  }
} as const;

const selectUser = {
  select: {
    id: true,
    email: true,
    first_name: true,
    last_name: true
  }
};
