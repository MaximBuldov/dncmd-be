import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  RawBodyRequest,
  Req,
  Response
} from '@nestjs/common';
import { Request, Response as Res } from 'express';
import { Auth } from 'src/auth/decorators/auth.decorator';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { CurrentUser } from 'src/auth/decorators/user.decorator';
import { Role, User } from 'src/generated/prisma/client';
import { CreateIntentDto } from './dto/create-intent.dto';
import { CreateOrderDto } from './dto/create-order.dto';
import { OrderQueryDto } from './dto/order-query.dto';
import { UpdateOrderDto } from './dto/update-order.dto';
import { OrderService } from './order.service';

@Controller('orders')
export class OrderController {
  constructor(private readonly orderService: OrderService) {}

  @Auth()
  @Post()
  create(@Body() createOrderDto: CreateOrderDto, @CurrentUser() user: User) {
    return this.orderService.create(createOrderDto, user);
  }

  @Auth()
  @Post('intent')
  createIntent(
    @Body() createIntentDto: CreateIntentDto,
    @CurrentUser() user: User
  ) {
    return this.orderService.createIntent(createIntentDto, user);
  }

  @Auth()
  @Get()
  async findAll(@Query() query: OrderQueryDto, @Response() res: Res) {
    const [orders, total] = await this.orderService.findAll(query);

    return res.set({ Total: total }).json(orders);
  }

  @Auth()
  @Patch(':id')
  async update(
    @Param('id') id: string,
    @Body() updateOrderDto: UpdateOrderDto
  ) {
    return this.orderService.update(+id, updateOrderDto);
  }

  @Post('update-stripe')
  @HttpCode(200)
  async updateStripe(
    @Req() req: RawBodyRequest<Request>,
    @Headers('stripe-signature') signature: string
  ) {
    return this.orderService.updateStripe(req.rawBody, signature, req.body);
  }

  @Auth()
  @Roles(Role.administrator)
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.orderService.remove(+id);
  }
}
