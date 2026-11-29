import { PrismaService } from 'src/prisma.service';
import { StatsService } from './stats.service';

// Jest here runs CommonJS and cannot load the ESM builds of @nestjs/common
// or the generated Prisma client, and the service only needs these pieces
jest.mock('@nestjs/common', () => ({
  Injectable: () => () => undefined
}));
jest.mock('src/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('src/generated/prisma/client', () => ({
  OrderStatus: { completed: 'completed', cancelled: 'cancelled' },
  PaymentMethod: { cash: 'cash', stripe: 'stripe', coupon: 'coupon' },
  ProductStatus: { canceled: 'canceled' },
  Role: { customer: 'customer' }
}));

// "Now" is Sunday 2026-11-29, noon in LA
const NOW = new Date('2026-11-29T20:00:00Z');
const at = (iso: string) => new Date(iso);

const student = (id: number, removed = false) => ({
  id,
  first_name: `First${id}`,
  last_name: `Last${id}`,
  email: `s${id}@test.dev`,
  instagram: `insta${id}`,
  billing_phone: `555-000${id}`,
  removed
});

// Tuesday classes, 7pm LA (= 03:00 UTC next day)
const heelsOct = { id: 1, date_time: at('2026-10-07T03:00:00Z') };
const frameOct = { id: 2, date_time: at('2026-10-07T04:00:00Z') };
const heelsNov = { id: 3, date_time: at('2026-11-25T03:00:00Z') };
const heelsDec = { id: 4, date_time: at('2026-12-02T03:00:00Z') };
const heelsAug = { id: 5, date_time: at('2026-08-05T03:00:00Z') };

const heels = { id: 10, name: 'Heels' };
const frameUp = { id: 11, name: 'Frame up' };

const bookings = [
  // student 1: regular, last came Aug 4 -> 117 days ago, nothing upcoming
  { user_id: 1, product: heelsAug },
  { user_id: 1, product: { id: 99, date_time: at('2026-07-29T03:00:00Z') } },
  { user_id: 1, product: { id: 98, date_time: at('2026-07-22T03:00:00Z') } },
  // student 2: came in Oct and Nov, booked for December -> not at risk
  { user_id: 2, product: heelsOct },
  { user_id: 2, product: frameOct },
  { user_id: 2, product: heelsNov },
  { user_id: 2, product: heelsDec },
  // student 3: first ever class in November
  { user_id: 3, product: heelsNov },
  // admin booking (user 50 is not a customer)
  { user_id: 50, product: heelsNov }
];

function makeService() {
  const prisma = {
    order: {
      findMany: jest.fn(({ where }) =>
        where.status === 'completed'
          ? [
              {
                total: 100,
                payment_method: 'stripe',
                created_at: at('2026-10-02T18:00:00Z'),
                customer_id: 2
              },
              {
                total: 40,
                payment_method: 'cash',
                // Nov 1, 00:30 UTC is still Oct 31 in LA
                created_at: at('2026-11-01T00:30:00Z'),
                customer_id: 3
              },
              {
                total: 60,
                payment_method: 'cash',
                created_at: at('2026-11-20T18:00:00Z'),
                customer_id: 3
              }
            ]
          : [
              {
                subtotal: 100,
                total: 80,
                coupons: [{ id: 7, code: 'FALL', discount_type: 'fixed_cart' }]
              },
              {
                subtotal: 50,
                total: 30,
                coupons: [
                  { id: 7, code: 'FALL', discount_type: 'fixed_cart' },
                  { id: 8, code: 'VIP', discount_type: 'percent' }
                ]
              }
            ]
      )
    },
    orderProduct: { findMany: jest.fn(() => bookings) },
    product: {
      findMany: jest.fn(() => [
        {
          ...heelsOct,
          name: 'Heels Oct 7',
          categories: [heels],
          stock_quantity: 11,
          _count: { wait_list: 0 }
        },
        {
          ...frameOct,
          name: 'Frame Up class',
          categories: [frameUp],
          stock_quantity: 0,
          _count: { wait_list: 2 }
        },
        {
          ...heelsNov,
          name: 'HEELS (new choreo)',
          categories: [heels],
          stock_quantity: 9,
          _count: { wait_list: 0 }
        }
      ])
    },
    user: {
      findMany: jest.fn(() => [student(1), student(2), student(3)])
    }
  };
  return new StatsService(prisma as unknown as PrismaService);
}

describe('StatsService', () => {
  beforeAll(() => {
    jest.useFakeTimers({ now: NOW });
  });
  afterAll(() => {
    jest.useRealTimers();
  });

  it('builds monthly revenue in LA time, split by payment method', async () => {
    const stats = await makeService().getStats(3);

    expect(stats.months).toEqual(['2026-09', '2026-10', '2026-11']);
    expect(stats.revenue).toEqual([
      { month: '2026-09', stripe: 0, cash: 0, total: 0, orders: 0 },
      { month: '2026-10', stripe: 100, cash: 40, total: 140, orders: 2 },
      { month: '2026-11', stripe: 0, cash: 60, total: 60, orders: 1 }
    ]);
  });

  it('counts new and returning active students, ignoring admins', async () => {
    const stats = await makeService().getStats(3);

    expect(stats.activeStudents).toEqual([
      { month: '2026-09', total: 0, new: 0, returning: 0 },
      { month: '2026-10', total: 1, new: 1, returning: 0 },
      { month: '2026-11', total: 2, new: 1, returning: 1 }
    ]);
  });

  it('flags regulars who stopped coming and have nothing booked', async () => {
    const stats = await makeService().getStats(3);

    expect(stats.atRisk).toHaveLength(1);
    expect(stats.atRisk[0]).toMatchObject({
      id: 1,
      visits: 3,
      days_since: 116,
      instagram: 'insta1'
    });
    expect(stats.atRisk[0]).not.toHaveProperty('removed');
  });

  it('splits coupon discount between coupons used on the same order', async () => {
    const stats = await makeService().getStats(3);

    expect(stats.coupons).toEqual([
      {
        id: 7,
        code: 'FALL',
        discount_type: 'fixed_cart',
        uses: 2,
        discount: 30,
        revenue: 95
      },
      {
        id: 8,
        code: 'VIP',
        discount_type: 'percent',
        uses: 1,
        discount: 10,
        revenue: 15
      }
    ]);
  });

  it('ranks top students by visits in the period, then by money spent', async () => {
    const stats = await makeService().getStats(3);

    expect(
      stats.topStudents.map(({ id, visits, spent }) => ({ id, visits, spent }))
    ).toEqual([
      { id: 2, visits: 3, spent: 100 },
      { id: 3, visits: 1, spent: 100 }
    ]);
  });

  it('summarises class fill per category, whatever the class is called', async () => {
    const stats = await makeService().getStats(3);

    expect(stats.classes.summary).toEqual([
      {
        category_id: 10,
        name: 'Heels',
        sessions: 2,
        // Oct: 1 booked + 11 free; Nov: 3 booked (incl. admin) + 9 free
        avg_booked: 2,
        avg_capacity: 12,
        fill_rate: 0.167,
        sold_out: 0,
        wait_list: 0
      },
      {
        category_id: 11,
        name: 'Frame up',
        sessions: 1,
        avg_booked: 1,
        avg_capacity: 1,
        fill_rate: 1,
        sold_out: 1,
        wait_list: 2
      }
    ]);
    expect(stats.classes.sessions.map((el) => el.booked)).toEqual([1, 1, 3]);
  });

  it('counts a class in each of its categories and keeps uncategorised ones', async () => {
    const service = makeService();
    const prisma = (service as unknown as { prisma: any }).prisma;
    prisma.product.findMany.mockReturnValue([
      {
        ...heelsOct,
        name: 'Combo',
        categories: [heels, frameUp],
        stock_quantity: 11,
        _count: { wait_list: 0 }
      },
      {
        ...frameOct,
        name: 'Workshop',
        categories: [],
        stock_quantity: 4,
        _count: { wait_list: 0 }
      }
    ]);

    const { summary } = (await service.getStats(3)).classes;

    expect(summary.map(({ name, sessions }) => ({ name, sessions }))).toEqual([
      { name: 'Heels', sessions: 1 },
      { name: 'Frame up', sessions: 1 },
      { name: 'No category', sessions: 1 }
    ]);
  });
});
