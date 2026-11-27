import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import dayjs from 'dayjs';
import { CouponService } from 'src/coupon/coupon.service';
import { BundleService } from 'src/bundle/bundle.service';
import {
  Coupon,
  OrderStatus,
  PaymentMethod,
  Prisma,
  User
} from 'src/generated/prisma/client';
import { MailService } from 'src/mail/mail.service';
import { PrismaService } from 'src/prisma.service';
import { ProductService } from 'src/product/product.service';
import Stripe from 'stripe';
import { CreateIntentDto } from './dto/create-intent.dto';
import { CreateOrderDto } from './dto/create-order.dto';
import { OrderQueryDto } from './dto/order-query.dto';
import { UpdateOrderDto } from './dto/update-order.dto';

@Injectable()
export class OrderService {
  private stripe: Stripe;
  private readonly logger = new Logger(OrderService.name);

  constructor(
    private prisma: PrismaService,
    private mailService: MailService,
    private productService: ProductService,
    private couponService: CouponService,
    private bundleService: BundleService
  ) {
    this.stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  }

  async create(data: CreateOrderDto, user: User) {
    // Prices and coupon amounts are always recomputed here: the client only
    // tells us which classes and which coupon codes are in the cart.
    const cart = await this.priceCart(
      +user.id,
      (data.line_items ?? []).map((el) => el?.product_id),
      (data.coupons ?? []).map((el) => el?.code).filter(Boolean)
    );
    const { total, subtotal } = cart;

    if (data.payment_method === PaymentMethod.coupon && total > 0)
      throw new BadRequestException(
        'Coupons do not cover the order total, choose another payment method'
      );

    if (data.payment_method === PaymentMethod.stripe)
      await this.assertIntentAmount(data.stripe_id, total);

    const order = await this.prisma.order.create({
      data: {
        payment_method: data.payment_method,
        note: data.note,
        status: OrderStatus.processing,
        total,
        subtotal,
        stripe_id: data.stripe_id || dayjs().toString(),
        customer: {
          connect: { id: +user.id }
        },
        line_items: {
          createMany: {
            data: cart.line_items.map((el) => ({
              ...el,
              user_id: +user.id
            }))
          }
        },
        coupons: {
          connect: cart.coupons.map((el) => ({ code: el.code }))
        }
      },
      include: {
        line_items: {
          include: {
            product: {
              select: {
                name: true,
                date_time: true
              }
            }
          }
        }
      }
    });

    [process.env.EMAIL, user.email].forEach((email) => {
      this.mailService.newOrder(email, order, user);
    });

    this.productService.updateProductsAmount(
      order.line_items.map((el) => el.product_id),
      'decrement'
    );

    cart.coupons.forEach((coupon) => {
      this.couponService.useCoupon(user.id, coupon, 'connect');
    });

    return order;
  }

  async createIntent({ products, coupons }: CreateIntentDto, user: User) {
    const { total } = await this.priceCart(+user.id, products, coupons);
    if (total < 0.5)
      throw new BadRequestException('Amount must be at least 50 cents');

    const totalInCents = toCents(total);

    try {
      const paymentIntent = await this.stripe.paymentIntents.create({
        amount: totalInCents,
        currency: 'usd',
        automatic_payment_methods: {
          enabled: true
        }
      });

      return {
        paymentIntentId: paymentIntent.id,
        clientSecret: paymentIntent.client_secret,
        total
      };
    } catch (error) {
      console.log(error);
      throw error;
    }
  }

  /**
   * Server-side price of a cart: bundle discounts from the DB and coupons
   * re-validated for this user and these classes.
   */
  private async priceCart(
    userId: number,
    productIds: number[] = [],
    couponCodes: string[] = []
  ) {
    const ids = [...new Set(productIds.map(Number))];
    if (ids.length === 0) throw new BadRequestException('Cart is empty');

    const products = (
      await this.bundleService.getProductsWithPrice(ids)
    ).flatMap((group) => group.products);
    if (products.length !== ids.length)
      throw new BadRequestException('Some classes in the cart were not found');
    if (products.some((p) => p.is_canceled))
      throw new BadRequestException('Some classes in the cart are canceled');

    const line_items = products.map((p) => ({
      product_id: p.id,
      subtotal: p.price,
      total: p.sale_price || p.price
    }));
    const itemsTotal = line_items.reduce((acc, el) => acc + el.total, 0);
    const subtotal = line_items.reduce((acc, el) => acc + el.subtotal, 0);

    const codes = [...new Set(couponCodes.map((c) => c.toLowerCase()))];
    const coupons: Coupon[] = [];
    for (const code of codes) {
      const res = await this.couponService.findOne(userId, {
        code,
        products: ids
      });
      if (!res.valid)
        throw new BadRequestException(
          `Coupon "${code}": ${res.message ?? 'not valid'}`
        );
      coupons.push(res.coupon);
    }
    const couponsTotal = coupons.reduce((acc, el) => acc + el.amount, 0);

    return {
      line_items,
      coupons,
      subtotal: round2(subtotal),
      total: round2(Math.max(0, itemsTotal - couponsTotal))
    };
  }

  private async assertIntentAmount(intentId: string, total: number) {
    if (!intentId) throw new BadRequestException('Payment intent is missing');

    let intent: Stripe.PaymentIntent;
    try {
      intent = await this.stripe.paymentIntents.retrieve(intentId);
    } catch {
      throw new BadRequestException('Payment intent not found');
    }

    if (intent.currency !== 'usd' || intent.amount !== toCents(total))
      throw new BadRequestException(
        'Cart has changed since checkout started, please try again'
      );
  }

  async findAll({
    per_page,
    page,
    customer,
    before,
    after,
    status,
    all
  }: OrderQueryDto) {
    const skip = all ? undefined : (+page - 1) * +per_page;

    const where: Prisma.OrderWhereInput = {
      customer_id: customer,
      created_at: {
        lte: before,
        gte: after
      },
      status: {
        in: status
      }
    };

    return await this.prisma.$transaction([
      this.prisma.order.findMany({
        where,
        take: all ? undefined : +per_page,
        skip,
        orderBy: { created_at: 'desc' },
        include: {
          line_items: {
            include: {
              product: {
                select: {
                  name: true,
                  date_time: true
                }
              }
            }
          },
          coupons: true,
          customer: {
            select: {
              first_name: true,
              last_name: true
            }
          }
        }
      }),
      this.prisma.order.count({ where })
    ]);
  }

  async update(id: number, data: UpdateOrderDto) {
    const order = await this.prisma.order.update({
      where: { id },
      data,
      include: {
        line_items: {
          include: {
            product: {
              select: {
                name: true
              }
            }
          }
        },
        coupons: true,
        customer: {
          select: {
            first_name: true,
            last_name: true
          }
        }
      }
    });

    if (data.status === 'cancelled') {
      this.productService.updateProductsAmount(
        order.line_items.map((el) => el.product_id),
        'increment'
      );
    }

    return order;
  }

  async updateStripe(
    rawBody: Buffer,
    signature: string | undefined,
    body: Stripe.Event
  ) {
    const event = this.parseStripeEvent(rawBody, signature, body);
    if (event.type !== 'payment_intent.succeeded') return { received: true };

    // The Stripe account also receives payments made outside this app
    // (payment links, invoices, etc.), so an unknown intent is not an error
    const paymentIntentId = event.data.object.id;
    const { count } = await this.prisma.order.updateMany({
      where: { stripe_id: paymentIntentId },
      data: { status: OrderStatus.completed }
    });
    if (!count) {
      this.logger.warn(`No order found for payment intent ${paymentIntentId}`);
    }

    return { received: true };
  }

  private parseStripeEvent(
    rawBody: Buffer,
    signature: string | undefined,
    body: Stripe.Event
  ): Stripe.Event {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) {
      this.logger.warn(
        'STRIPE_WEBHOOK_SECRET is not set, skipping webhook signature check'
      );
      return body;
    }

    try {
      return this.stripe.webhooks.constructEvent(rawBody, signature, secret);
    } catch {
      throw new BadRequestException('Invalid Stripe signature');
    }
  }

  async remove(id: number) {
    await this.prisma.orderProduct.deleteMany({
      where: { order_id: id }
    });

    const order = await this.prisma.order.delete({
      where: { id },
      include: { line_items: true, coupons: true }
    });

    this.productService.updateProductsAmount(
      order.line_items.map((el) => el.product_id),
      'increment'
    );

    if (order.coupons[0]) {
      this.couponService.useCoupon(
        order.customer_id,
        order.coupons[0],
        'disconnect'
      );
    }

    return order;
  }
}

const toCents = (amount: number) => Math.round(amount * 100);
const round2 = (amount: number) => toCents(amount) / 100;
