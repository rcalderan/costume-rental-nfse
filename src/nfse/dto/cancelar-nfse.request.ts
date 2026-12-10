import { IsIn, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class CancelarNfseRequest {
  @IsString()
  @IsNotEmpty()
  chaveAcesso!: string;

  @IsString()
  @IsNotEmpty()
  justificativa!: string;

  /**
   * Código da justificativa do evento 101101: 1=Erro de emissão,
   * 2=Serviço não prestado, 9=Outros. Default: 1.
   */
  @IsOptional()
  @IsIn(['1', '2', '9'])
  cMotivo?: '1' | '2' | '9';
}
