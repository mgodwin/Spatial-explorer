# Builds a small Rails-shaped git repository used for isolated tests and the
# PR-review walkthrough. It is synthetic on purpose (see docs/RESULTS.md); real
# corpora (Mastodon, Lobsters, Sidekiq, Solid Queue, Rack) drive the design.
#
#   ruby test/fixtures/make_shop.rb DEST [--noise N]
require "fileutils"
dest = ARGV[0] or abort "usage: make_shop.rb DEST [--noise N]"
noise = (ARGV[ARGV.index("--noise") + 1].to_i rescue 0) if ARGV.include?("--noise")
noise ||= 0
FileUtils.rm_rf(dest)
FileUtils.mkdir_p(dest)
def w(dest, path, body)
  f = File.join(dest, path)
  FileUtils.mkdir_p(File.dirname(f))
  File.write(f, body)
end
def git(dest, *a) = system("git", "-C", dest, *a, out: File::NULL, err: File::NULL) || abort("git #{a.join(' ')} failed")

schema_noise = (1..noise / 20).map { |i| %(  create_table "widget#{i}s" do |t|\n    t.string "name"\n    t.integer "order_id"\n  end\n) }.join
w dest, "db/schema.rb", <<~R
  ActiveRecord::Schema[7.1].define(version: 1) do
    create_table "orders" do |t|
      t.integer "customer_id"
      t.string "status"
      t.integer "total_cents"
      t.datetime "paid_at"
      t.datetime "receipt_sent_at"
    end
    create_table "line_items" do |t|
      t.integer "order_id"
      t.integer "product_id"
      t.integer "quantity"
      t.integer "price_cents"
    end
    create_table "products" do |t|
      t.string "name"
      t.integer "stock"
    end
    create_table "customers" do |t|
      t.string "email"
      t.string "name"
    end
    create_table "payments" do |t|
      t.integer "order_id"
      t.integer "amount_cents"
      t.string "provider_ref"
    end
  #{schema_noise}end
R
w dest, "app/models/application_record.rb", "class ApplicationRecord < ActiveRecord::Base\n  self.abstract_class = true\nend\n"
w dest, "app/jobs/application_job.rb", "class ApplicationJob < ActiveJob::Base\nend\n"
w dest, "app/mailers/application_mailer.rb", "class ApplicationMailer < ActionMailer::Base\nend\n"
w dest, "app/models/customer.rb", <<~R
  class Customer < ApplicationRecord
    has_many :orders
    validates :email, presence: true

    def display_name
      name.presence || email
    end
  end
R
w dest, "app/models/product.rb", <<~R
  class Product < ApplicationRecord
    has_many :line_items

    def reserve!(quantity)
      raise OutOfStock if stock < quantity
      update!(stock: stock - quantity)
    end
  end
R
w dest, "app/models/line_item.rb", <<~R
  class LineItem < ApplicationRecord
    belongs_to :order
    belongs_to :product

    def subtotal_cents
      quantity * price_cents
    end
  end
R
w dest, "app/models/payment.rb", <<~R
  class Payment < ApplicationRecord
    belongs_to :order
  end
R
order_noise = (1..noise).map { |i| "  def noise_method_#{i}(x)\n    x.to_s * #{i % 7 + 1}\n  end\n" }.join
assoc_noise = (1..noise / 20).map { |i| "  has_many :widget#{i}s\n" }.join
w dest, "app/models/order.rb", <<~R
  class Order < ApplicationRecord
    belongs_to :customer
    has_many :line_items
    has_many :payments
  #{assoc_noise}
    validates :customer, presence: true
    before_save :recalculate_total
    after_commit :notify_warehouse, on: :update

    scope :paid, -> { where(status: "paid") }

    def recalculate_total
      self.total_cents = line_items.sum(&:subtotal_cents)
    end

    def mark_paid!(payment)
      update!(status: "paid", paid_at: Time.current)
      payments << payment
    end

    def notify_warehouse
      WarehouseClient.new.ship(self) if status == "paid"
    end
  #{order_noise}end
R
w dest, "app/clients/warehouse_client.rb", <<~R
  class WarehouseClient
    def ship(order)
      Faraday.post("https://warehouse.example/ship", { order_id: order.id, items: order.line_items.count })
    end
  end
R
w dest, "app/services/payment_gateway.rb", <<~R
  class PaymentGateway
    class Declined < StandardError; end

    def charge(customer, amount_cents)
      response = Stripe::Charge.create(amount: amount_cents, customer: customer.email)
      raise Declined, response.message unless response.paid
      Payment.new(amount_cents: amount_cents, provider_ref: response.id)
    end
  end
R
w dest, "app/mailers/receipt_mailer.rb", <<~R
  class ReceiptMailer < ApplicationMailer
    def receipt(order)
      @order = order
      mail(to: order.customer.email, subject: "Your receipt")
    end
  end
R
w dest, "app/services/checkout_service.rb", <<~R
  class CheckoutService
    def initialize(gateway: PaymentGateway.new)
      @gateway = gateway
    end

    def call(order)
      return { ok: false, error: "empty" } if order.line_items.empty?

      order.line_items.each do |item|
        item.product.reserve!(item.quantity)
      end

      payment = @gateway.charge(order.customer, order.total_cents)
      order.mark_paid!(payment)
      ReceiptMailer.receipt(order).deliver_now
      order.update!(receipt_sent_at: Time.current)

      { ok: true, order: order, total: order.total_cents }
    rescue PaymentGateway::Declined => e
      { ok: false, error: e.message }
    end
  end
R
w dest, "app/controllers/application_controller.rb", "class ApplicationController < ActionController::Base\nend\n"
w dest, "app/controllers/orders_controller.rb", <<~R
  class OrdersController < ApplicationController
    def create
      order = Order.find(params[:id])
      result = CheckoutService.new.call(order)
      if result[:ok]
        render json: { id: order.id, total: result[:total] }
      else
        render json: { error: result[:error] }, status: 422
      end
    end

    def show
      @order = Order.find(params[:id])
      render json: { id: @order.id, status: @order.status }
    end
  end
R
w dest, "app/controllers/admin/reports_controller.rb", <<~R
  module Admin
    class ReportsController < ApplicationController
      def index
        orders = Order.paid.includes(:line_items)
        render json: { count: orders.count, revenue: orders.sum(:total_cents) }
      end
    end
  end
R
w dest, "spec/services/checkout_service_spec.rb", <<~R
  RSpec.describe CheckoutService do
    it "charges and returns total" do
      result = CheckoutService.new.call(order)
      expect(result[:total]).to eq(100)
    end
  end
R
git dest, "init", "-q", "-b", "main"
git dest, "add", "-A"
git dest, "-c", "user.name=fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "Checkout sends receipt synchronously"

# ---- the PR: receipt delivery moves into a background job, bulk stamp replaces update!,
#      the return contract gains receipt_status and loses order.
w dest, "app/jobs/send_receipt_job.rb", <<~R
  class SendReceiptJob < ApplicationJob
    queue_as :mailers

    def perform(order_id)
      order = Order.find(order_id)
      return if order.receipt_sent_at.present?
      ReceiptMailer.receipt(order).deliver_now
      Order.where(id: order.id).update_all(receipt_sent_at: Time.current)
    end
  end
R
w dest, "app/services/checkout_service.rb", <<~R
  class CheckoutService
    def initialize(gateway: PaymentGateway.new)
      @gateway = gateway
    end

    def call(order)
      return { ok: false, error: "empty" } if order.line_items.empty?

      Order.transaction do
        order.line_items.each do |item|
          item.product.reserve!(item.quantity)
        end
      end

      payment = @gateway.charge(order.customer, order.total_cents)
      order.mark_paid!(payment)
      SendReceiptJob.perform_later(order.id) if order.customer.email.present?

      { ok: true, total: order.total_cents, receipt_status: "queued" }
    rescue PaymentGateway::Declined => e
      { ok: false, error: e.message }
    end
  end
R
git dest, "add", "-A"
git dest, "-c", "user.name=fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "Send receipts from a background job"

# ---- a seemingly unrelated change: a concern included into Order adds a callback
#      that changes what mark_paid! does.
w dest, "app/models/concerns/loyalty_points.rb", <<~R
  module LoyaltyPoints
    extend ActiveSupport::Concern

    included do
      after_save :award_points
    end

    def award_points
      return unless saved_change_to_status? && status == "paid"
      LoyaltyLedger.credit(customer, total_cents / 100)
    end
  end
R
w dest, "app/services/loyalty_ledger.rb", <<~R
  class LoyaltyLedger
    def self.credit(customer, points)
      Faraday.post("https://loyalty.example/credit", { customer: customer.id, points: points })
    end
  end
R
o = File.read(File.join(dest, "app/models/order.rb")).sub("class Order < ApplicationRecord\n", "class Order < ApplicationRecord\n  include LoyaltyPoints\n")
w dest, "app/models/order.rb", o
git dest, "add", "-A"
git dest, "-c", "user.name=fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "Add loyalty points"
puts "built #{dest} (noise=#{noise})"
