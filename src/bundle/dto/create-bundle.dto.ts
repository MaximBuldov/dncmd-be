import { Transform } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min
} from 'class-validator';

export class CreateBundleDto {
  @IsArray()
  @ArrayNotEmpty()
  @IsInt({ each: true })
  products: number[];

  @Transform(({ value }) => (value === '' || value == null ? value : +value))
  @IsNumber()
  @Min(0)
  discount: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string | null;
}
