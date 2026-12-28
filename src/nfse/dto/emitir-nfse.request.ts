import 'reflect-metadata';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEmail,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class BemMovelRequest {
  @IsString()
  @Matches(/^\d{8}$/, { message: 'ncm deve conter 8 dígitos numéricos' })
  ncm!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  descricao!: string;

  @IsString()
  @Matches(/^[1-9]\d{0,2}$/, {
    message: 'quantidade deve ser inteiro de 1 a 999',
  })
  quantidade!: string;
}

export class EmitirNfseRequest {
  /**
   * Código de Tributação Nacional (6 dígitos). Quando ausente, o backend usa
   * o valor configurado no emitente (sistema/cnpj).
   */
  @IsOptional()
  @IsString()
  @Matches(/^\d{6}$/)
  cTribNac?: string;

  @IsOptional()
  @IsString()
  cNBS?: string;

  /**
   * Descrição do serviço. Quando ausente, o backend usa a descrição padrão
   * configurada no emitente.
   */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  descricaoServico?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{7}$/)
  codigoMunicipioPrestacao?: string;

  @IsNumber()
  @Min(0.01)
  vServ!: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  aliqIss?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  pTotTribSN?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  pTotTribFed?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  pTotTribEst?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  pTotTribMun?: number;

  @IsOptional()
  @IsString()
  nomeTomador?: string;

  @IsOptional()
  @IsString()
  docTomador?: string;

  @IsOptional()
  @IsEmail()
  emailTomador?: string;

  /**
   * Bens móveis locados (IBSCBS/bensMoveis). Obrigatório quando cTribNac é
   * 990401 (E0963, NT 009/2026) e proibido para outros códigos (E0967).
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => BemMovelRequest)
  bensMoveis?: BemMovelRequest[];

  @IsOptional()
  @IsString()
  @Matches(/^\d{3}$/)
  cstIbsCbs?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{6}$/)
  cClassTrib?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{6}$/)
  cIndOp?: string;
}
