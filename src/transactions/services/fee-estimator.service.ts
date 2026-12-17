import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Transaction, TransactionType } from '../entities/transaction.entity';
import { FeesService, CalculatedFee } from '../../fees/fees.service';
import {
  FeeTransactionType,
  FeeType,
} from '../../fees/entities/fee-config.entity';
import { ExchangeRatesService } from '../../exchange-rates/exchange-rates.service';
import { StellarService } from '../../modules/stellar/stellar.service';
import { RedisService } from '../../modules/redis/redis.service';
import { CurrencyPairService } from '../../currencies/services/currency-pair.service';
import Decimal from 'decimal.js';

export interface FeeBreakdown {
  amount: string;
  currency: string;
  percent?: string;
}

export interface FeeEstimateResult {
  fromAmount: string;
  fromCurrency: string;
  toAmount: string;
  toCurrency: string;
  recipient: {
    receives: string;
    currency: string;
  };
  fees: {
    platformFee: FeeBreakdown;
    networkFee: FeeBreakdown;
    markupFee: FeeBreakdown;
    total: FeeBreakdown;
  };
  exchangeRate: number | null;
  totalDeducted: string;
  validForSeconds: number;
}

export interface ConversionEstimateResult {
  fromAmount: string;
  fromCurrency: string;
  toAmount: string;
  toCurrency: string;
  fees: {
    conversionFee: FeeBreakdown;
    platformFee: FeeBreakdown;
    total: FeeBreakdown;
  };
  exchangeRate: number;
  totalDeducted: string;
  validForSeconds: number;
}

export interface BatchEstimateResult {
  estimates: FeeEstimateResult[];
  totalFees: string;
  feeCurrency: string;
}

const ESTIMATE_TTL_SECONDS = 30;
const MARKUP_PERCENT = 0.35;

@Injectable()
export class FeeEstimatorService {
  private readonly logger = new Logger(FeeEstimatorService.name);

  constructor(
    @InjectRepository(Transaction)
    private readonly transactionRepository: Repository<Transaction>,
    private readonly feesService: FeesService,
    private readonly exchangeRatesService: ExchangeRatesService,
    private readonly stellarService: StellarService,
    private readonly redisService: RedisService,
    private readonly currencyPairService: CurrencyPairService,
  ) {}

  async estimateTransaction(
    userId: string,
    params: {
      type: TransactionType;
      amount: number;
      currency: string;
      toCurrency?: string;
    },
  ): Promise<FeeEstimateResult> {
    const fromCurrency = params.currency.toUpperCase();
    const isSwap = params.type === TransactionType.SWAP;
    const toCurrency = isSwap
      ? (params.toCurrency ?? params.currency).toUpperCase()
      : fromCurrency;

    const platformFee = await this.feesService.calculateFee(
      this.mapTransactionType(params.type),
      fromCurrency,
      params.amount,
    );

    const isDeposit = params.type === TransactionType.DEPOSIT;
    const exchangeRate = isSwap
      ? (
          await this.exchangeRatesService.getFreshRate(
            fromCurrency,
            toCurrency,
          )
        ).rate
      : null;
    let toAmount = new Decimal(params.amount).times(exchangeRate ?? 1);
    if (isSwap) {
      try {
        const pair = await this.currencyPairService.validatePair(fromCurrency, toCurrency);
        toAmount = toAmount.times(
          new Decimal(1).minus(new Decimal(pair.spreadPercent).div(100)),
        );
      } catch {
        // Keep base quote when pair config is unavailable.
      }
    }

    const platformFeeAmount = new Decimal(platformFee.feeAmount);
    const totalFees = platformFeeAmount;
    const zeroFee = new Decimal(0);
    const recipientReceives = isDeposit
      ? new Decimal(params.amount).minus(platformFeeAmount)
      : toAmount;
    const totalDeducted = isDeposit
      ? new Decimal(params.amount)
      : new Decimal(params.amount).plus(totalFees);

    const result: FeeEstimateResult = {
      fromAmount: params.amount.toFixed(8),
      fromCurrency,
      toAmount: toAmount.toFixed(8),
      toCurrency,
      recipient: {
        receives: recipientReceives.toFixed(8),
        currency: toCurrency,
      },
      fees: {
        platformFee: {
          amount: platformFeeAmount.toFixed(8),
          currency: fromCurrency,
          percent:
            platformFee.feeType === FeeType.PERCENTAGE
              ? this.getFeePercentage(platformFee)
              : undefined,
        },
        networkFee: {
          amount: zeroFee.toFixed(8),
          currency: fromCurrency,
        },
        markupFee: {
          amount: zeroFee.toFixed(8),
          currency: fromCurrency,
          percent: '0',
        },
        total: {
          amount: totalFees.toFixed(8),
          currency: fromCurrency,
        },
      },
      exchangeRate,
      totalDeducted: totalDeducted.toFixed(8),
      validForSeconds: ESTIMATE_TTL_SECONDS,
    };

    const cacheKey = this.redisService.key(
      'estimate',
      `${userId}:${this.hashParams(params)}`,
    );
    await this.redisService.setJson(cacheKey, result, ESTIMATE_TTL_SECONDS);

    return result;
  }

  async estimateConversion(
    userId: string,
    params: {
      fromCurrency: string;
      toCurrency: string;
      fromAmount: number;
    },
  ): Promise<ConversionEstimateResult> {
    const fromCurrency = params.fromCurrency.toUpperCase();
    const toCurrency = params.toCurrency.toUpperCase();

    const rateResponse = await this.exchangeRatesService.getFreshRate(
      fromCurrency,
      toCurrency,
    );
    const baseRate = rateResponse.rate;

    const markupRate = new Decimal(baseRate)
      .times(new Decimal(1).minus(new Decimal(MARKUP_PERCENT).div(100)))
      .toDecimalPlaces(8)
      .toNumber();

    const grossToAmount = new Decimal(params.fromAmount).times(markupRate);

    const conversionFee = await this.feesService.calculateFee(
      FeeTransactionType.CONVERT,
      toCurrency,
      grossToAmount.toNumber(),
    );
    const conversionFeeAmount = new Decimal(conversionFee.feeAmount);
    const totalFees = conversionFeeAmount;
    const netToAmount = grossToAmount.minus(totalFees);

    const result: ConversionEstimateResult = {
      fromAmount: params.fromAmount.toFixed(8),
      fromCurrency,
      toAmount: netToAmount.toFixed(8),
      toCurrency,
      fees: {
        conversionFee: {
          amount: conversionFeeAmount.toFixed(8),
          currency: conversionFee.feeCurrency,
          percent:
            conversionFee.feeType === FeeType.PERCENTAGE
              ? this.getFeePercentage(conversionFee)
              : undefined,
        },
        platformFee: {
          amount: '0.00000000',
          currency: toCurrency,
        },
        total: {
          amount: totalFees.toFixed(8),
          currency: toCurrency,
        },
      },
      exchangeRate: markupRate,
      totalDeducted: params.fromAmount.toFixed(8),
      validForSeconds: ESTIMATE_TTL_SECONDS,
    };

    const cacheKey = this.redisService.key(
      'estimate',
      `conversion:${userId}:${this.hashParams(params)}`,
    );
    await this.redisService.setJson(cacheKey, result, ESTIMATE_TTL_SECONDS);

    return result;
  }

  async estimateBatch(
    userId: string,
    transactions: Array<{
      type: TransactionType;
      amount: number;
      currency: string;
      toCurrency?: string;
    }>,
  ): Promise<BatchEstimateResult> {
    if (transactions.length > 20) {
      throw new BadRequestException(
        'Batch estimate is limited to 20 transactions',
      );
    }

    const estimates = await Promise.all(
      transactions.map((tx) => this.estimateTransaction(userId, tx)),
    );

    const totalFees = estimates.reduce(
      (sum, e) => sum.plus(e.fees.total.amount),
      new Decimal(0),
    );

    return {
      estimates,
      totalFees: totalFees.toFixed(8),
      feeCurrency: estimates[0]?.fromCurrency ?? 'XLM',
    };
  }

  private mapTransactionType(type: TransactionType): FeeTransactionType {
    const mapping: Record<TransactionType, FeeTransactionType> = {
      [TransactionType.DEPOSIT]: FeeTransactionType.DEPOSIT,
      [TransactionType.WITHDRAW]: FeeTransactionType.WITHDRAW,
      [TransactionType.SWAP]: FeeTransactionType.SWAP,
      [TransactionType.LOAN_DISBURSEMENT]: FeeTransactionType.DEPOSIT,
      [TransactionType.LOAN_REPAYMENT]: FeeTransactionType.DEPOSIT,
    };
    return mapping[type] ?? FeeTransactionType.DEPOSIT;
  }

  private getFeePercentage(fee: CalculatedFee): string | undefined {
    return fee.feeType === FeeType.PERCENTAGE ? fee.feeValue : undefined;
  }

  private hashParams(params: Record<string, unknown>): string {
    const str = JSON.stringify(params, Object.keys(params).sort());
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash |= 0;
    }
    return Math.abs(hash).toString(36);
  }
}
