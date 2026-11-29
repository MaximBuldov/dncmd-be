import { Transform } from 'class-transformer';
import { IsInt, Max, Min } from 'class-validator';

export class StatsQueryDto {
  // How many calendar months back to report, including the current one
  @IsInt()
  @Min(1)
  @Max(24)
  @Transform(({ value }) => (value ? +value : 6))
  months: number = 6;
}
