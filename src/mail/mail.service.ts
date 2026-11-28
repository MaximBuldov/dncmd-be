import { BrevoClient } from '@getbrevo/brevo';
import { Injectable, Logger } from '@nestjs/common';
import dayjs from 'dayjs';
import { readFileSync } from 'fs';
import handlebars from 'handlebars';
import { join } from 'path';
import {
  Order,
  OrderProduct,
  Product,
  User
} from 'src/generated/prisma/client';

interface OrderProductWithName extends OrderProduct {
  product: Pick<Product, 'name' | 'date_time'>;
}

interface OrderWithItems extends Order {
  line_items: OrderProductWithName[];
}

@Injectable()
export class MailService {
  private brevo: BrevoClient;
  private readonly logger = new Logger(MailService.name);

  constructor() {
    this.brevo = new BrevoClient({ apiKey: process.env.BREVO_API_KEY });
  }
  private loadTemplate(templateName: string, context: any): string {
    const templateDir =
      process.env.TEMPLATES_DIR || join(__dirname, 'templates');
    const templatePath = join(templateDir, `${templateName}.html`);
    const source = readFileSync(templatePath, 'utf8');
    const template = handlebars.compile(source);
    return template(context);
  }
  /**
   * Most emails are fire-and-forget notifications, so by default a failure is
   * only logged. Not awaited, a rejected promise here used to be an unhandled
   * rejection, which makes Node exit and takes the whole API down.
   * Pass `rethrow` when the caller must report the failure (password reset).
   */
  async sendMail(
    to: string,
    subject: string,
    data: any,
    template: string,
    { rethrow = false }: { rethrow?: boolean } = {}
  ): Promise<boolean> {
    try {
      const html = this.loadTemplate(template, data);
      await this.brevo.transactionalEmails.sendTransacEmail({
        subject,
        htmlContent: html,
        sender: { name: 'DanceMode', email: process.env.EMAIL },
        to: [{ email: to }]
      });
      this.logger.log(`Sent "${template}" email to ${to}`);
      return true;
    } catch (err) {
      // Brevo's error message already includes the response body
      this.logger.error(
        `Failed to send "${template}" email to ${to}: ${err?.message ?? err}`
      );
      if (rethrow) throw new Error(`Email could not be sent`);
      return false;
    }
  }

  async newOrder(email: string, order: OrderWithItems, user: User) {
    await this.sendMail(
      email,
      `New Order #${order.id} - Dance Mode`,
      {
        orderId: order.id,
        orderDate: dayjs(order.created_at).format('MM/DD/YYYY'),
        customer: {
          name: `${user.first_name} ${user.last_name}`,
          phone: user.billing_phone,
          email: user.email
        },
        products: order.line_items.map((el) => ({
          name: el.product.name,
          date_time: dayjs(el.product.date_time).format('MM/DD/YYYY ha'),
          total: el.total
        })),
        subtotal: `$${order.subtotal}`,
        discount: `$${order.subtotal - order.total}`,
        total: `$${order.total}`
      },
      'new-order'
    );
  }

  async welcome(email: string, name: string) {
    await this.sendMail(
      email,
      'Welcome to the Dance Mode Family',
      { name },
      'welcome'
    );
  }

  async newStudent(user: User) {
    await this.sendMail(
      process.env.EMAIL,
      'New Student - Dance Mode',
      {
        name: `${user.first_name} ${user.last_name}`,
        phone: user.billing_phone,
        insta: user.instagram,
        dob: dayjs(user.dob).format('MM/DD/YYYY'),
        email: user.email
      },
      'new-user'
    );
  }

  async coupon(
    user: Pick<User, 'email' | 'first_name'>,
    code: string,
    amount: number
  ) {
    return await this.sendMail(
      user.email,
      'New Coupon - Dance Mode',
      {
        name: user.first_name,
        code,
        amount
      },
      'coupon'
    );
  }

  async cancelClass(
    user: Pick<User, 'email' | 'first_name' | 'last_name'>,
    product: Pick<Product, 'name' | 'date_time'>
  ) {
    await this.sendMail(
      process.env.EMAIL,
      'Class Canceled - Dance Mode',
      {
        name: `${user.first_name} ${user.last_name}`,
        email: user.email,
        className: product.name,
        dateTime: dayjs(product.date_time).format('MM/DD/YYYY h:mma')
      },
      'cancel-class'
    );
  }

  async waitList(
    user: Pick<User, 'email' | 'first_name' | 'last_name'>,
    product: Pick<Product, 'name' | 'date_time'>
  ) {
    await this.sendMail(
      process.env.EMAIL,
      'Wait List - Dance Mode',
      {
        name: `${user.first_name} ${user.last_name}`,
        email: user.email,
        className: product.name,
        dateTime: dayjs(product.date_time).format('MM/DD/YYYY h:mma')
      },
      'wait-list'
    );
  }

  async resetPassword(user: User, link: string) {
    await this.sendMail(
      user.email,
      'Reset Password - Dance Mode',
      {
        name: user.first_name,
        link
      },
      'reset-password',
      { rethrow: true }
    );
  }
}
