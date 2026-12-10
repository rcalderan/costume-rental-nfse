/**
 * Resultado do cancelamento de NFS-e via evento 101101.
 * `PENDING` indica falha transiente persistida no RetryStore para replay;
 * `CANCELLED` confirma o evento aceito pela Sefin.
 */
export interface CancelarNfseResponse {
  status: 'CANCELLED' | 'PENDING';
  /** Id do `<evento>` processado (chave do pedido de cancelamento). */
  cancelProtocol?: string;
  cancelledAt?: Date;
  /** XML do evento de cancelamento assinado pela Sefin. */
  eventXml?: string;
  processingDate?: Date;
}
