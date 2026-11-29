import { Injectable } from '@nestjs/common';
import dayjs from 'dayjs';
import timezone from 'dayjs/plugin/timezone';
import utc from 'dayjs/plugin/utc';
import {
  OrderStatus,
  PaymentMethod,
  ProductStatus,
  Role
} from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma.service';

dayjs.extend(utc);
dayjs.extend(timezone);

// The studio works in LA time; months and "days ago" are counted there
const TZ = 'America/Los_Angeles';

// A student is "at risk" when they used to come regularly but stopped
const AT_RISK_MIN_VISITS = 3;
const AT_RISK_MIN_DAYS = 30;
const AT_RISK_MAX_DAYS = 180;
const TOP_STUDENTS = 10;

const monthKey = (date: Date) => dayjs(date).tz(TZ).format('YYYY-MM');

@Injectable()
export class StatsService {
  constructor(private prisma: PrismaService) {}

  async getStats(months: number) {
    const now = dayjs().tz(TZ);
    const from = now
      .startOf('month')
      .subtract(months - 1, 'month')
      .toDate();
    const monthKeys = Array.from({ length: months }, (_, i) =>
      now.subtract(months - 1 - i, 'month').format('YYYY-MM')
    );

    const [paidOrders, bookings, classes, couponOrders] = await Promise.all([
      this.prisma.order.findMany({
        where: { status: OrderStatus.completed, created_at: { gte: from } },
        select: {
          total: true,
          payment_method: true,
          created_at: true,
          customer_id: true
        }
      }),
      // Every active booking ever: needed to know when a student first came
      // and when they were last seen, not only inside the selected period
      this.prisma.orderProduct.findMany({
        where: {
          order: { status: { not: OrderStatus.cancelled } },
          OR: [
            { productStatus: null },
            { productStatus: { not: ProductStatus.canceled } }
          ],
          product: { is_canceled: false }
        },
        select: {
          user_id: true,
          product: { select: { id: true, date_time: true } }
        }
      }),
      this.prisma.product.findMany({
        where: {
          is_canceled: false,
          date_time: { gte: from, lt: now.toDate() }
        },
        select: {
          id: true,
          name: true,
          date_time: true,
          stock_quantity: true,
          categories: { select: { id: true, name: true } },
          _count: { select: { wait_list: true } }
        },
        orderBy: { date_time: 'asc' }
      }),
      this.prisma.order.findMany({
        where: {
          status: { not: OrderStatus.cancelled },
          created_at: { gte: from },
          coupons: { some: {} }
        },
        select: {
          subtotal: true,
          total: true,
          coupons: { select: { id: true, code: true, discount_type: true } }
        }
      })
    ]);

    const students = await this.prisma.user.findMany({
      where: {
        role: Role.customer,
        id: { in: [...new Set(bookings.map((el) => el.user_id))] }
      },
      select: {
        id: true,
        first_name: true,
        last_name: true,
        email: true,
        instagram: true,
        billing_phone: true,
        removed: true
      }
    });
    const studentById = new Map(students.map((el) => [el.id, el]));
    // Admin test bookings and unknown users stay out of student stats
    const studentBookings = bookings.filter((el) =>
      studentById.has(el.user_id)
    );

    return {
      months: monthKeys,
      revenue: this.revenue(paidOrders, monthKeys),
      activeStudents: this.activeStudents(studentBookings, monthKeys),
      atRisk: this.atRisk(studentBookings, studentById, now),
      coupons: this.coupons(couponOrders),
      topStudents: this.topStudents(
        studentBookings,
        paidOrders,
        studentById,
        from,
        now.toDate()
      ),
      classes: this.classes(classes, bookings)
    };
  }

  private revenue(
    orders: {
      total: number;
      payment_method: PaymentMethod | null;
      created_at: Date;
    }[],
    monthKeys: string[]
  ) {
    const byMonth = new Map(
      monthKeys.map((month) => [
        month,
        { month, stripe: 0, cash: 0, total: 0, orders: 0 }
      ])
    );
    for (const order of orders) {
      const row = byMonth.get(monthKey(order.created_at));
      if (!row) continue;
      if (order.payment_method === PaymentMethod.stripe)
        row.stripe += order.total;
      if (order.payment_method === PaymentMethod.cash) row.cash += order.total;
      row.total += order.total;
      row.orders += 1;
    }
    return [...byMonth.values()].map((row) => ({
      ...row,
      stripe: round(row.stripe),
      cash: round(row.cash),
      total: round(row.total)
    }));
  }

  private activeStudents(
    bookings: { user_id: number; product: { date_time: Date } }[],
    monthKeys: string[]
  ) {
    const firstMonth = new Map<number, string>();
    const usersByMonth = new Map<string, Set<number>>();
    for (const { user_id, product } of bookings) {
      const month = monthKey(product.date_time);
      const first = firstMonth.get(user_id);
      if (!first || month < first) firstMonth.set(user_id, month);
      if (!usersByMonth.has(month)) usersByMonth.set(month, new Set());
      usersByMonth.get(month)!.add(user_id);
    }

    return monthKeys.map((month) => {
      const users = [...(usersByMonth.get(month) ?? [])];
      const newcomers = users.filter((id) => firstMonth.get(id) === month);
      return {
        month,
        total: users.length,
        new: newcomers.length,
        returning: users.length - newcomers.length
      };
    });
  }

  private atRisk(
    bookings: { user_id: number; product: { date_time: Date } }[],
    studentById: Map<number, StudentInfo>,
    now: dayjs.Dayjs
  ) {
    const visits = new Map<
      number,
      { past: number; last: Date | null; upcoming: boolean }
    >();
    for (const { user_id, product } of bookings) {
      const entry = visits.get(user_id) ?? {
        past: 0,
        last: null,
        upcoming: false
      };
      if (product.date_time >= now.toDate()) entry.upcoming = true;
      else {
        entry.past += 1;
        if (!entry.last || product.date_time > entry.last)
          entry.last = product.date_time;
      }
      visits.set(user_id, entry);
    }

    return [...visits.entries()]
      .map(([id, { past, last, upcoming }]) => ({
        student: studentById.get(id)!,
        visits: past,
        last_visit: last,
        upcoming,
        days_since: last ? now.diff(dayjs(last).tz(TZ), 'day') : null
      }))
      .filter(
        (el) =>
          !el.student.removed &&
          !el.upcoming &&
          el.visits >= AT_RISK_MIN_VISITS &&
          el.days_since !== null &&
          el.days_since >= AT_RISK_MIN_DAYS &&
          el.days_since <= AT_RISK_MAX_DAYS
      )
      .sort((a, b) => a.days_since! - b.days_since!)
      .map(({ student, visits, last_visit, days_since }) => ({
        ...pickContact(student),
        visits,
        last_visit,
        days_since
      }));
  }

  private coupons(
    orders: {
      subtotal: number;
      total: number;
      coupons: { id: number; code: string; discount_type: string }[];
    }[]
  ) {
    const byCoupon = new Map<
      number,
      {
        id: number;
        code: string;
        discount_type: string;
        uses: number;
        discount: number;
        revenue: number;
      }
    >();
    for (const order of orders) {
      // An order can carry several coupons: split its discount evenly
      const share = 1 / order.coupons.length;
      const discount = Math.max(order.subtotal - order.total, 0);
      for (const coupon of order.coupons) {
        const row = byCoupon.get(coupon.id) ?? {
          ...coupon,
          uses: 0,
          discount: 0,
          revenue: 0
        };
        row.uses += 1;
        row.discount += discount * share;
        row.revenue += order.total * share;
        byCoupon.set(coupon.id, row);
      }
    }
    return [...byCoupon.values()]
      .map((row) => ({
        ...row,
        discount: round(row.discount),
        revenue: round(row.revenue)
      }))
      .sort((a, b) => b.uses - a.uses || b.discount - a.discount);
  }

  private topStudents(
    bookings: { user_id: number; product: { date_time: Date } }[],
    paidOrders: { total: number; customer_id: number }[],
    studentById: Map<number, StudentInfo>,
    from: Date,
    to: Date
  ) {
    const stats = new Map<number, { visits: number; spent: number }>();
    const entry = (id: number) => {
      if (!stats.has(id)) stats.set(id, { visits: 0, spent: 0 });
      return stats.get(id)!;
    };
    for (const { user_id, product } of bookings) {
      if (product.date_time >= from && product.date_time < to)
        entry(user_id).visits += 1;
    }
    for (const order of paidOrders) {
      if (studentById.has(order.customer_id))
        entry(order.customer_id).spent += order.total;
    }

    return [...stats.entries()]
      .map(([id, { visits, spent }]) => ({
        ...pickContact(studentById.get(id)!),
        visits,
        spent: round(spent)
      }))
      .sort((a, b) => b.visits - a.visits || b.spent - a.spent)
      .slice(0, TOP_STUDENTS);
  }

  private classes(
    products: {
      id: number;
      date_time: Date;
      stock_quantity: number;
      categories: { id: number; name: string }[];
      _count: { wait_list: number };
    }[],
    bookings: { product: { id: number } }[]
  ) {
    const bookedById = new Map<number, number>();
    for (const { product } of bookings)
      bookedById.set(product.id, (bookedById.get(product.id) ?? 0) + 1);

    // Classes are grouped by category (Heels, Frame up, ...). A class in
    // several categories counts in each; one without any is kept visible
    const sessions = products.flatMap((el) => {
      const booked = bookedById.get(el.id) ?? 0;
      const categories = el.categories.length ? el.categories : [NO_CATEGORY];
      return categories.map((category) => ({
        id: el.id,
        category_id: category.id,
        name: category.name,
        date_time: el.date_time,
        booked,
        // stock_quantity is the number of seats still free, so the class
        // size is what was booked plus what is left
        capacity: booked + Math.max(el.stock_quantity, 0),
        wait_list: el._count.wait_list
      }));
    });

    const byCategory = new Map<number, typeof sessions>();
    for (const session of sessions) {
      if (!byCategory.has(session.category_id))
        byCategory.set(session.category_id, []);
      byCategory.get(session.category_id)!.push(session);
    }
    const summary = [...byCategory.values()]
      .map((list) => {
        const booked = sum(list.map((el) => el.booked));
        const capacity = sum(list.map((el) => el.capacity));
        return {
          category_id: list[0].category_id,
          name: list[0].name,
          sessions: list.length,
          avg_booked: round(booked / list.length, 1),
          avg_capacity: round(capacity / list.length, 1),
          fill_rate: capacity ? round(booked / capacity, 3) : 0,
          sold_out: list.filter((el) => el.capacity && el.booked >= el.capacity)
            .length,
          wait_list: sum(list.map((el) => el.wait_list))
        };
      })
      .sort((a, b) => b.sessions - a.sessions);

    return { summary, sessions };
  }
}

const NO_CATEGORY = { id: 0, name: 'No category' };

type StudentInfo = {
  id: number;
  first_name: string;
  last_name: string;
  email: string;
  instagram: string;
  billing_phone: string;
  removed: boolean;
};

const pickContact = ({
  id,
  first_name,
  last_name,
  email,
  instagram,
  billing_phone
}: StudentInfo) => ({
  id,
  first_name,
  last_name,
  email,
  instagram,
  billing_phone
});

const sum = (values: number[]) => values.reduce((acc, el) => acc + el, 0);

const round = (value: number, digits = 2) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};
