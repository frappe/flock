"""Executable PROPOSAL fixture, NOT the existing Central contract or live adapter.
Models the required all-service pre-draft gate without inventing a remote route.
"""
from copy import deepcopy
from decimal import Decimal

class InvoiceGate:
    def __init__(self,required_services):
        self.required=frozenset(required_services);self.seals={};self.invoices={}

    def seal(self,period,receipt):
        if receipt.get('sealed') is not True or receipt['service'] not in self.required:
            raise ValueError('invalid_seal')
        key=(period,receipt['service'])
        if key in self.seals and self.seals[key]!=receipt: raise ValueError('seal_conflict')
        self.seals[key]=deepcopy(receipt)

    def draft(self,period):
        if period in self.invoices: return deepcopy(self.invoices[period])
        if any((period,s) not in self.seals for s in self.required): raise ValueError('awaiting_usage')
        receipts=[self.seals[period,s] for s in sorted(self.required)]
        amount=sum(Decimal(r['quantity'])*Decimal('0.000000003') for r in receipts)
        invoice=dict(period=period,receipts=deepcopy(receipts),synthetic_amount=format(amount,'f'))
        self.invoices[period]=invoice
        return deepcopy(invoice)

    def reconcile_payment(self,outcome):
        return 'settled' if outcome=='succeeded' else 'held'
