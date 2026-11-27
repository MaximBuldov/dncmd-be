import {
  ArrayNotEmpty,
  IsArray,
  IsInt,
  IsOptional,
  IsString
} from 'class-validator';

export class CreateIntentDto {
  @IsArray()
  @ArrayNotEmpty()
  @IsInt({ each: true })
  products: number[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  coupons?: string[] = [];
}
